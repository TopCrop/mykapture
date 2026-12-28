import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useCreateLead, useEvents, useCreateFollowUpBooking, calculateLeadScore, useOrgSolutionOptions, useOrgFeatures, useProfiles } from "@/hooks/useData";
import { X as XIcon } from "lucide-react";
import { useOrg } from "@/hooks/useOrg";
import { supabase } from "@/integrations/supabase/client";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ClassificationBadge } from "@/components/LeadBadges";
import { BusinessCardScanner } from "@/components/BusinessCardScanner";
import { VoiceNoteRecorder } from "@/components/VoiceNoteRecorder";
import { Loader2, Sparkles, Camera, Mic, CalendarIcon, Clock, Zap, AlertTriangle, Globe, Info } from "lucide-react";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { toast } from "sonner";
import { format } from "date-fns";
import { cn } from "@/lib/utils";
import { queueLeadOffline, newId } from "@/lib/offlineQueue";
import type { LeadClassification } from "@/types/lead";

const DEFAULT_NEED_OPTIONS = ["automation", "integration", "analytics", "reporting", "marketing", "security", "compliance", "other"];

interface LeadCaptureDialogProps {
  open: boolean;
  onClose: () => void;
  mode?: "quick" | "full";
}

export function LeadCaptureDialog({ open, onClose, mode = "full" }: LeadCaptureDialogProps) {
  const { user, isSalesRep } = useAuth();
  const createLead = useCreateLead();
  const createBooking = useCreateFollowUpBooking();
  const { data: events } = useEvents();
  const { orgId } = useOrg();
  const { data: customOptions = [] } = useOrgSolutionOptions(orgId);
  const { data: orgFeatures } = useOrgFeatures();
  const showFollowUp = !!orgFeatures?.schedule_follow_up;
  const needOptions = customOptions.length > 0 ? customOptions.map((o) => o.label) : DEFAULT_NEED_OPTIONS;
  const visibleEvents = useMemo(() => {
    if (!events) return [];
    if (isSalesRep) return events.filter((e) => e.status === 'active');
    return events;
  }, [events, isSalesRep]);
  const [step, setStep] = useState(1);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [captureMode, setCaptureMode] = useState<"quick" | "full">(mode);

  // Pre-warm Edge Functions on dialog open to avoid cold-start latency
  useEffect(() => {
    if (!open) return;
    const prewarm = async () => {
      await Promise.allSettled([
        supabase.functions.invoke('scan-business-card', { body: { ping: true } }),
        supabase.functions.invoke('transcribe-voice', { body: { ping: true } }),
      ]);
    };
    prewarm();
  }, [open]);

  // Contact info
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [company, setCompany] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [website, setWebsite] = useState("");
  const [currentSolution, setCurrentSolution] = useState("");

  // BANT
  const [budget, setBudget] = useState("");
  const [authority, setAuthority] = useState("");
  const [needs, setNeeds] = useState<string[]>([]);
  const [timeline, setTimeline] = useState("");
  const [employees, setEmployees] = useState("");

  // Meta
  const [eventId, setEventId] = useState("");
  const [showEventWarning, setShowEventWarning] = useState(false);
  const [notes, setNotes] = useState("");
  const [classOverride, setClassOverride] = useState<LeadClassification | "">("");
  const [voiceNoteUrl, setVoiceNoteUrl] = useState("");
  const [transcription, setTranscription] = useState("");
  // Made once per lead and reused for every attempt, so a retry never creates a duplicate.
  const [leadClientId, setLeadClientId] = useState<string>(() => newId());
  const [savingOnDevice, setSavingOnDevice] = useState(false);

  // Attention To (Quick mode only)
  const [attentionToUserId, setAttentionToUserId] = useState<string | null>(null);
  const [attentionToName, setAttentionToName] = useState("");
  const [attentionQuery, setAttentionQuery] = useState("");
  const [attentionDropdownOpen, setAttentionDropdownOpen] = useState(false);
  const { data: allProfiles = [] } = useProfiles();
  const orgMembers = useMemo(
    () => allProfiles.filter((p) => p.org_id === orgId && p.user_id !== user?.id),
    [allProfiles, orgId, user?.id]
  );
  const attentionMatches = useMemo(() => {
    const raw = attentionQuery.replace(/^@/, "").trim().toLowerCase();
    if (!raw) return orgMembers.slice(0, 6);
    return orgMembers
      .filter((p) => (p.display_name || "").toLowerCase().includes(raw))
      .slice(0, 6);
  }, [orgMembers, attentionQuery]);
  const clearAttention = () => {
    setAttentionToUserId(null);
    setAttentionToName("");
    setAttentionQuery("");
  };
  const selectAttentionMember = (member: { user_id: string; display_name: string | null }) => {
    setAttentionToUserId(member.user_id);
    setAttentionToName(member.display_name || "");
    setAttentionQuery("");
    setAttentionDropdownOpen(false);
  };
  const commitAttentionFreeText = () => {
    const v = attentionQuery.replace(/^@/, "").trim();
    if (v && !attentionToUserId) {
      setAttentionToName(v);
      setAttentionToUserId(null);
      setAttentionQuery("");
    }
    setAttentionDropdownOpen(false);
  };
  const getInitials = (n: string) =>
    n.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase()).join("") || "?";

  // Calendar booking
  const [followUpDate, setFollowUpDate] = useState<Date | undefined>();
  const [followUpTime, setFollowUpTime] = useState("10:00");
  const [followUpDuration, setFollowUpDuration] = useState("30");
  const [meetingType, setMeetingType] = useState("call");

  // Duplicate detection
  const [duplicateInfo, setDuplicateInfo] = useState<{
    is_duplicate: boolean;
    is_own?: boolean;
    lead_id?: string;
    lead_name?: string;
    captured_by_name?: string;
  } | null>(null);
  const [checkingDuplicate, setCheckingDuplicate] = useState(false);
  const [nameAttempted, setNameAttempted] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounced duplicate check (#3)
  const checkDuplicate = useCallback((emailVal: string, phoneVal: string, eventVal: string) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!user || !eventVal || (!emailVal && !phoneVal)) {
      setDuplicateInfo(null);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      setCheckingDuplicate(true);
      try {
        const { data, error } = await supabase.rpc("check_duplicate_lead", {
          _email: emailVal || "",
          _phone: phoneVal || "",
          _event_id: eventVal,
          _current_user_id: user.id,
        });
        if (!error && data) {
          setDuplicateInfo(data as any);
        } else {
          setDuplicateInfo(null);
        }
      } catch {
        setDuplicateInfo(null);
      } finally {
        setCheckingDuplicate(false);
      }
    }, 500);
  }, [user]);

  // Cleanup debounce on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  // Clear eventId if selected event is completed
  useEffect(() => {
    if (eventId && events) {
      const selected = events.find((e) => e.id === eventId);
      if (selected?.status === 'completed') {
        setEventId("");
        toast.warning("That event has ended. Please select an active event.");
      }
    }
  }, [eventId, events]);

  const handleEmailChange = (val: string) => {
    setEmail(val);
    checkDuplicate(val, phone, eventId);
  };
  const handlePhoneChange = (val: string) => {
    setPhone(val);
    checkDuplicate(email, val, eventId);
  };
  const handleEventChange = (val: string) => {
    setEventId(val);
    setShowEventWarning(false);
    checkDuplicate(email, phone, val);
  };
  const [bookFollowUp, setBookFollowUp] = useState(false);

  const scoring = calculateLeadScore({
    title,
    bant_budget: budget || null,
    bant_authority: authority || null,
    bant_timeline: timeline || null,
    bant_employees: employees || null,
    quick: captureMode === "quick"
      ? { hasEmail: !!email.trim(), hasPhone: !!phone.trim(), hasNotes: !!(notes.trim() || transcription) }
      : undefined,
  });

  const toggleNeed = (need: string) => {
    setNeeds((prev) => (prev.includes(need) ? prev.filter((n) => n !== need) : [...prev, need]));
  };

  // If the sign-in expires mid-capture the app may return to the sign-in screen,
  // so the unsaved lead is set aside and put back the next time the form opens.
  const draftKey = user ? `kapture_lead_draft_${user.id}` : null;
  const keepDraft = () => {
    if (!draftKey) return;
    try {
      localStorage.setItem(draftKey, JSON.stringify({
        leadClientId, captureMode, step, name, title, company, email, phone, website, currentSolution,
        budget, authority, needs, timeline, employees, eventId, notes, classOverride, voiceNoteUrl,
        transcription, attentionToUserId, attentionToName, bookFollowUp, followUpTime,
        followUpDuration, meetingType, followUpDate: followUpDate?.toISOString(),
      }));
    } catch (error) {
      console.error("Could not set the lead aside:", error);
    }
  };
  const dropDraft = () => {
    if (draftKey) localStorage.removeItem(draftKey);
  };
  useEffect(() => {
    if (!open || !draftKey) return;
    let d: any;
    try {
      d = JSON.parse(localStorage.getItem(draftKey) || "null");
    } catch {
      d = null;
    }
    if (!d) return;
    localStorage.removeItem(draftKey);
    setLeadClientId(d.leadClientId); setCaptureMode(d.captureMode); setStep(d.step);
    setName(d.name); setTitle(d.title); setCompany(d.company); setEmail(d.email); setPhone(d.phone);
    setWebsite(d.website); setCurrentSolution(d.currentSolution); setBudget(d.budget);
    setAuthority(d.authority); setNeeds(d.needs); setTimeline(d.timeline); setEmployees(d.employees);
    setEventId(d.eventId); setNotes(d.notes); setClassOverride(d.classOverride);
    setVoiceNoteUrl(d.voiceNoteUrl); setTranscription(d.transcription);
    setAttentionToUserId(d.attentionToUserId); setAttentionToName(d.attentionToName);
    setBookFollowUp(d.bookFollowUp); setFollowUpTime(d.followUpTime);
    setFollowUpDuration(d.followUpDuration); setMeetingType(d.meetingType);
    setFollowUpDate(d.followUpDate ? new Date(d.followUpDate) : undefined);
    toast.info("Restored the lead you were entering.");
  }, [open, draftKey]);

  const resetForm = () => {
    setStep(1);
    setCaptureMode(mode);
    setName(""); setTitle(""); setCompany(""); setEmail(""); setPhone(""); setWebsite(""); setCurrentSolution("");
    setBudget(""); setAuthority(""); setNeeds([]); setTimeline(""); setEmployees("");
    setEventId(""); setNotes(""); setClassOverride("");
    setDuplicateInfo(null);
    setVoiceNoteUrl(""); setTranscription(""); setLeadClientId(newId());
    dropDraft();
    setFollowUpDate(undefined); setFollowUpTime("10:00"); setFollowUpDuration("30");
    setMeetingType("call"); setBookFollowUp(false); setNameAttempted(false);
    setShowEventWarning(false);
    setAttentionToUserId(null); setAttentionToName(""); setAttentionQuery(""); setAttentionDropdownOpen(false);
  };

  // Card scan triggers duplicate check (#4)
  const handleCardScanned = (contact: { name?: string; title?: string; company?: string; email?: string; phone?: string; website?: string }) => {
    if (contact.name) setName(contact.name);
    if (contact.title) setTitle(contact.title);
    if (contact.company) setCompany(contact.company);
    const scannedEmail = contact.email || email;
    const scannedPhone = contact.phone || phone;
    if (contact.email) setEmail(contact.email);
    if (contact.phone) setPhone(contact.phone);
    if (contact.website) setWebsite(contact.website);
    toast.success("Contact info filled from business card!");
    // Trigger duplicate check with scanned values
    checkDuplicate(scannedEmail, scannedPhone, eventId);
  };

  const handleVoiceTranscribed = (result: { transcription: string; extracted_name?: string; extracted_company?: string; extracted_needs?: string; summary?: string }, url: string) => {
    setVoiceNoteUrl(url);
    setTranscription(result.transcription);
    if (result.summary) {
      setNotes((prev) => prev ? `${prev}\n\n[Voice note] ${result.summary}` : `[Voice note] ${result.summary}`);
    } else {
      setNotes((prev) => prev ? `${prev}\n\n[Voice note] ${result.transcription}` : `[Voice note] ${result.transcription}`);
    }
    if (!name && result.extracted_name) setName(result.extracted_name);
    if (!company && result.extracted_company) setCompany(result.extracted_company);
  };

  const handleSubmit = async () => {
    if (!user || savingOnDevice) return;
    const finalClassification = classOverride || scoring.classification;
    const leadData = {
      id: leadClientId,
      name,
      title: title || null,
      company: company || null,
      email: email || null,
      phone: phone || null,
      website: website || null,
      current_solution: currentSolution || null,
      bant_budget: budget || null,
      bant_authority: authority || null,
      bant_need: needs.length > 0 ? needs : null,
      bant_timeline: timeline || null,
      bant_employees: employees || null,
      event_id: eventId || null,
      notes: notes || null,
      voice_note_url: voiceNoteUrl && voiceNoteUrl !== "offline-pending" ? voiceNoteUrl : null,
      transcription: transcription || null,
      score: scoring.score,
      classification: finalClassification,
      captured_by: user.id,
      is_duplicate: duplicateInfo?.is_duplicate ? true : false,
      duplicate_of: duplicateInfo?.is_duplicate ? (duplicateInfo.lead_id ?? null) : null,
      attention_to_user_id: attentionToUserId,
      attention_to_name: attentionToName || null,
    } as any;

    // The form is cleared only after the phone confirms it has the lead.
    const saveOnDevice = async (message: string) => {
      if (!orgId || !user?.id) {
        toast.error("Cannot save offline without an organization context.");
        return;
      }
      setSavingOnDevice(true);
      try {
        await queueLeadOffline(leadData, { orgId, userId: user.id });
      } catch (error) {
        console.error("Saving on the device failed:", error);
        toast.error(
          "This lead was NOT saved: your phone couldn't store it. Keep this form open and try again when you have signal.",
          { duration: 15_000 }
        );
        return;
      } finally {
        setSavingOnDevice(false);
      }
      toast.success(message);
      resetForm();
      onClose();
    };

    if (!navigator.onLine) {
      await saveOnDevice("Lead saved offline! Will sync when connected.");
      return;
    }

    const isNetworkError = (err: any) => {
      if (!err) return false;
      if (err.name === "AbortError" || err.name === "TimeoutError") return true;
      if (err instanceof TypeError) return true;
      const msg = (err.message || "").toString().toLowerCase();
      return (
        msg.includes("failed to fetch") ||
        msg.includes("networkerror") ||
        msg.includes("network request failed") ||
        msg.includes("timeout") ||
        msg.includes("load failed")
      );
    };

    let created: any;
    try {
      created = await Promise.race([
        createLead.mutateAsync(leadData),
        new Promise((_, reject) =>
          setTimeout(() => {
            const e = new Error("Request timed out");
            (e as any).name = "TimeoutError";
            reject(e);
          }, 10_000)
        ),
      ]);
    } catch (error: any) {
      if (isNetworkError(error)) {
        createLead.reset(); // the stalled request must not leave the button disabled
        await saveOnDevice("Slow connection — lead saved on device and will sync automatically");
        return;
      }
      // A duplicate ID means an earlier attempt already reached the server.
      if (error?.code !== "23505") {
        console.error("Lead capture failed:", error);
        toast.error(error?.message || "Failed to capture lead. Please try again.");
        return;
      }
      created = { id: leadClientId };
    }

    // Lead is saved — secondary actions must not block success
    if (showFollowUp && bookFollowUp && followUpDate && created) {
      try {
        const [hours, minutes] = followUpTime.split(":").map(Number);
        const bookingDate = new Date(followUpDate);
        bookingDate.setHours(hours, minutes, 0, 0);
        await createBooking.mutateAsync({
          lead_id: created.id,
          booked_by: user.id,
          follow_up_date: bookingDate.toISOString(),
          duration_minutes: parseInt(followUpDuration),
          meeting_type: meetingType,
        });
      } catch (err) {
        console.error("Follow-up booking failed:", err);
        toast.warning("Lead saved, but follow-up booking failed — add it from the lead detail page");
      }
    }

    if (attentionToUserId && created) {
      try {
        const captureName = user.user_metadata?.full_name || user.email || "A teammate";
        const leadLabel = `${name}${company ? ` (${company})` : ""}`;
        const { error: notifError } = await supabase.from("notifications" as any).insert({
          user_id: attentionToUserId,
          type: "attention",
          lead_id: created.id,
          message: `${captureName} tagged you on a lead: ${leadLabel}`,
        });
        if (notifError) throw notifError;
      } catch (err) {
        console.error("Notification insert failed:", err);
        toast.warning("Lead saved, but tagged rep wasn't notified — you can re-tag from the lead detail page");
      }
    }

    toast.success("Lead captured successfully!");
    resetForm();
    onClose();
  };


  const isQuickMode = captureMode === "quick";

  return (
    <>
      <Dialog open={open} onOpenChange={(o) => { if (!o) { resetForm(); onClose(); } }}>
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {isQuickMode ? (
                <>
                  <Zap className="h-4 w-4 text-primary" />
                  Quick Capture
                </>
              ) : (
                `Capture New Lead — Step ${step}/3`
              )}
            </DialogTitle>
            {step === 1 && (
              <div className="flex gap-1 mt-1">
                <Button
                  variant={isQuickMode ? "default" : "outline"}
                  size="sm"
                  className="text-[10px] h-6 px-2 gap-1"
                  onClick={() => setCaptureMode("quick")}
                >
                  <Zap className="h-2.5 w-2.5" /> Quick
                </Button>
                <Button
                  variant={!isQuickMode ? "default" : "outline"}
                  size="sm"
                  className="text-[10px] h-6 px-2"
                  onClick={() => setCaptureMode("full")}
                >
                  Full BANT
                </Button>
              </div>
            )}
          </DialogHeader>

          {/* QUICK MODE */}
          {isQuickMode && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label className="text-xs">Event</Label>
                <Select value={eventId} onValueChange={handleEventChange} disabled={isSalesRep && visibleEvents.length === 0}>
                  <SelectTrigger><SelectValue placeholder="Select event" /></SelectTrigger>
                  <SelectContent>
                    {isSalesRep && visibleEvents.length === 0 ? (
                      <SelectItem value="__none__" disabled>No active events — contact your admin</SelectItem>
                    ) : (
                      visibleEvents.map((e) => (
                        <SelectItem key={e.id} value={e.id}>
                          {e.name}{!isSalesRep ? ` (${e.status})` : ""}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
                {!eventId && !showEventWarning && (
                  <p className="text-[11px] text-muted-foreground">
                    Tag the event first — leads without an event won't appear in event reports.
                  </p>
                )}
                {showEventWarning && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2">
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-400 mt-0.5 shrink-0" />
                    <p className="text-xs text-amber-400 leading-snug">
                      No event tagged — this lead won't appear in event reports.{" "}
                      <button
                        type="button"
                        className="underline font-medium hover:text-amber-300 transition-colors"
                        onClick={() => { setShowEventWarning(false); handleSubmit(); }}
                      >
                        Submit anyway
                      </button>
                    </p>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-muted-foreground">CONTACT INFO</h3>
                <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setScannerOpen(true)}>
                  <Camera className="h-3.5 w-3.5" />
                  Scan Card
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 space-y-1.5">
                  <Label className="text-xs">Full Name *</Label>
                  <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Sarah Chen" autoFocus required />
                  {nameAttempted && !name.trim() && <p className="text-xs text-destructive">Full name is required</p>}
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Company</Label>
                  <Input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="TechCorp" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Email</Label>
                  <Input type="email" value={email} onChange={(e) => handleEmailChange(e.target.value)} placeholder="sarah@techcorp.com" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Phone</Label>
                  <Input value={phone} onChange={(e) => handlePhoneChange(e.target.value)} placeholder="+1-555-0101" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Title (optional)</Label>
                  <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="VP Engineering" />
                </div>
                <div className="col-span-2 space-y-1.5">
                  <Label className="text-xs">Current Solution (optional)</Label>
                  <Input value={currentSolution} onChange={(e) => setCurrentSolution(e.target.value)} placeholder="e.g. Salesforce, HubSpot, Excel" />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Attention To (optional)</Label>
                {attentionToName ? (
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
                        attentionToUserId
                          ? "bg-primary/15 text-primary border border-primary/30"
                          : "bg-muted text-muted-foreground border border-border"
                      )}
                    >
                      <span className="h-4 w-4 rounded-full bg-background/40 flex items-center justify-center text-[9px] font-semibold">
                        {getInitials(attentionToName)}
                      </span>
                      {attentionToName}
                      <button
                        type="button"
                        onClick={clearAttention}
                        className="hover:opacity-70"
                        aria-label="Clear attention to"
                      >
                        <XIcon className="h-3 w-3" />
                      </button>
                    </span>
                  </div>
                ) : (
                  <div className="relative">
                    <Input
                      value={attentionQuery}
                      onChange={(e) => { setAttentionQuery(e.target.value); setAttentionDropdownOpen(true); }}
                      onFocus={() => setAttentionDropdownOpen(true)}
                      onBlur={() => setTimeout(commitAttentionFreeText, 150)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          if (attentionMatches.length > 0) {
                            selectAttentionMember(attentionMatches[0] as any);
                          } else {
                            commitAttentionFreeText();
                          }
                        }
                      }}
                      placeholder="@mention or search rep name"
                    />
                    {attentionDropdownOpen && attentionMatches.length > 0 && (
                      <div className="absolute z-50 mt-1 w-full rounded-md border border-border bg-popover shadow-md max-h-56 overflow-y-auto">
                        {attentionMatches.map((m: any) => (
                          <button
                            key={m.user_id}
                            type="button"
                            onMouseDown={(e) => { e.preventDefault(); selectAttentionMember(m); }}
                            className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs hover:bg-secondary/60"
                          >
                            <span className="h-6 w-6 rounded-full bg-primary/15 text-primary flex items-center justify-center text-[10px] font-semibold">
                              {getInitials(m.display_name || "?")}
                            </span>
                            <span className="truncate">{m.display_name || "Unnamed"}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Voice Note (optional)</Label>
                <VoiceNoteRecorder onTranscribed={handleVoiceTranscribed} leadClientId={leadClientId} />
                {transcription && (
                  <div className="p-2 rounded bg-muted/50 border text-xs text-muted-foreground mt-1">
                    <strong>Transcription:</strong> {transcription.slice(0, 150)}{transcription.length > 150 ? "…" : ""}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Quick Notes</Label>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Key takeaway..." rows={2} />
              </div>

              {duplicateInfo?.is_duplicate && (
                <Alert className="border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-400 [&>svg]:text-amber-600">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription className="text-xs">
                    This lead may already exist at this event. You can still submit — it will be flagged as a duplicate in reports.
                  </AlertDescription>
                </Alert>
              )}

              <Button className="w-full" onClick={() => {
                if (!eventId) {
                  setShowEventWarning(true);
                } else {
                  setShowEventWarning(false);
                  handleSubmit();
                }
              }} disabled={!name.trim() || createLead.isPending || savingOnDevice}>
                {createLead.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Zap className="mr-2 h-4 w-4" />}
                {createLead.isPending || savingOnDevice ? "Saving…" : !navigator.onLine ? "Save Offline" : "Capture Lead"}
              </Button>

              <p className="text-[10px] text-muted-foreground text-center">
                You can add BANT qualification later from the lead detail view.
              </p>
            </div>
          )}

          {/* FULL MODE: Step 1 */}
          {!isQuickMode && step === 1 && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-muted-foreground">CONTACT INFORMATION</h3>
                <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setScannerOpen(true)}>
                  <Camera className="h-3.5 w-3.5" />
                  Scan Card
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2 space-y-1.5">
                  <Label className="text-xs">Full Name *</Label>
                  <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Sarah Chen" required />
                  {nameAttempted && !name.trim() && <p className="text-xs text-destructive">Full name is required</p>}
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Title</Label>
                  <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="VP Engineering" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Company</Label>
                  <Input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="TechCorp" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Email</Label>
                  <Input type="email" value={email} onChange={(e) => handleEmailChange(e.target.value)} placeholder="sarah@techcorp.com" />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">Phone</Label>
                  <Input value={phone} onChange={(e) => handlePhoneChange(e.target.value)} placeholder="+1-555-0101" />
                </div>
                <div className="col-span-2 space-y-1.5">
                  <Label className="text-xs flex items-center gap-1"><Globe className="h-3 w-3" /> Website</Label>
                  <Input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://techcorp.com" />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">Event</Label>
                <Select value={eventId} onValueChange={handleEventChange} disabled={isSalesRep && visibleEvents.length === 0}>
                  <SelectTrigger><SelectValue placeholder="Select event" /></SelectTrigger>
                  <SelectContent>
                    {isSalesRep && visibleEvents.length === 0 ? (
                      <SelectItem value="__none__" disabled>No active events — contact your admin</SelectItem>
                    ) : (
                      visibleEvents.map((e) => (
                        <SelectItem key={e.id} value={e.id}>
                          {e.name}{!isSalesRep ? ` (${e.status})` : ""}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Attention To (optional)</Label>
                {attentionToName ? (
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
                        attentionToUserId
                          ? "bg-primary/15 text-primary border border-primary/30"
                          : "bg-muted text-muted-foreground border border-border"
                      )}
                    >
                      <span className="h-4 w-4 rounded-full bg-background/40 flex items-center justify-center text-[9px] font-semibold">
                        {getInitials(attentionToName)}
                      </span>
                      {attentionToName}
                      <button type="button" onClick={clearAttention} className="hover:opacity-70" aria-label="Clear attention to">
                        <XIcon className="h-3 w-3" />
                      </button>
                    </span>
                  </div>
                ) : (
                  <div className="relative">
                    <Input
                      value={attentionQuery}
                      onChange={(e) => { setAttentionQuery(e.target.value); setAttentionDropdownOpen(true); }}
                      onFocus={() => setAttentionDropdownOpen(true)}
                      onBlur={() => setTimeout(commitAttentionFreeText, 150)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          if (attentionMatches.length > 0) {
                            selectAttentionMember(attentionMatches[0] as any);
                          } else {
                            commitAttentionFreeText();
                          }
                        }
                      }}
                      placeholder="@mention or search rep name"
                    />
                    {attentionDropdownOpen && attentionMatches.length > 0 && (
                      <div className="absolute z-50 mt-1 w-full rounded-md border border-border bg-popover shadow-md max-h-56 overflow-y-auto">
                        {attentionMatches.map((m: any) => (
                          <button
                            key={m.user_id}
                            type="button"
                            onMouseDown={(e) => { e.preventDefault(); selectAttentionMember(m); }}
                            className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs hover:bg-secondary/60"
                          >
                            <span className="h-6 w-6 rounded-full bg-primary/15 text-primary flex items-center justify-center text-[10px] font-semibold">
                              {getInitials(m.display_name || "?")}
                            </span>
                            <span className="truncate">{m.display_name || "Unnamed"}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Voice Note</Label>
                <VoiceNoteRecorder onTranscribed={handleVoiceTranscribed} leadClientId={leadClientId} />
                {transcription && (
                  <div className="p-2 rounded bg-muted/50 border text-xs text-muted-foreground mt-1">
                    <strong>Transcription:</strong> {transcription.slice(0, 200)}{transcription.length > 200 ? "…" : ""}
                  </div>
                )}
              </div>

              {duplicateInfo?.is_duplicate && (
                <Alert className="border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-400 [&>svg]:text-amber-600">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertDescription className="text-xs">
                    This lead may already exist at this event. You can still submit — it will be flagged as a duplicate in reports.
                  </AlertDescription>
                </Alert>
              )}

              <Button className="w-full" onClick={() => { setNameAttempted(true); if (name.trim()) setStep(2); }}>
                Next: Qualification
              </Button>
            </div>
          )}

          {!isQuickMode && step === 2 && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label className="text-xs">Current Solution (optional)</Label>
                <Input value={currentSolution} onChange={(e) => setCurrentSolution(e.target.value)} placeholder="e.g. Salesforce, HubSpot, Excel" />
              </div>
              <div className="relative rounded-lg border border-primary/20 border-t-2 border-t-primary/40 bg-primary/[0.03] p-4 space-y-3">
                <div className="flex items-start gap-2.5">
                  <div className="h-6 w-6 shrink-0 rounded-full bg-primary/15 text-primary text-xs font-semibold flex items-center justify-center">1</div>
                  <div className="space-y-0.5">
                    <div className="text-[10px] uppercase tracking-wider text-primary/70 font-medium">Step 1 of 2 · Qualify the opportunity</div>
                    <h3 className="text-sm font-semibold text-foreground">BANT Qualification</h3>
                    <p className="text-xs text-muted-foreground">Score budget, authority, timeline, and company size.</p>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label className="text-xs">Budget</Label>
                    <Select value={budget} onValueChange={setBudget}>
                      <SelectTrigger><SelectValue placeholder="Select" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="confirmed">Confirmed</SelectItem>
                        <SelectItem value="exploring">Exploring</SelectItem>
                        <SelectItem value="no_budget">No Budget</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs">Authority</Label>
                    <Select value={authority} onValueChange={setAuthority}>
                      <SelectTrigger><SelectValue placeholder="Select" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="decision_maker">Decision Maker</SelectItem>
                        <SelectItem value="influencer">Influencer</SelectItem>
                        <SelectItem value="researcher">Researcher</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs">Timeline</Label>
                    <Select value={timeline} onValueChange={setTimeline}>
                      <SelectTrigger><SelectValue placeholder="Select" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="immediate">Immediate</SelectItem>
                        <SelectItem value="3_months">3 Months</SelectItem>
                        <SelectItem value="6_months">6 Months</SelectItem>
                        <SelectItem value="1_year_plus">1 Year+</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs">Employees</Label>
                    <Select value={employees} onValueChange={setEmployees}>
                      <SelectTrigger><SelectValue placeholder="Select" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1-50">1–50</SelectItem>
                        <SelectItem value="50-200">50–200</SelectItem>
                        <SelectItem value="200-500">200–500</SelectItem>
                        <SelectItem value="500-1000">500–1,000</SelectItem>
                        <SelectItem value="1000+">1,000+</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>

              <div className="relative rounded-lg border border-primary/20 border-t-2 border-t-primary/40 bg-primary/[0.03] p-4 space-y-3">
                <div className="flex items-start gap-2.5">
                  <div className="h-6 w-6 shrink-0 rounded-full bg-primary/15 text-primary text-xs font-semibold flex items-center justify-center">2</div>
                  <div className="space-y-0.5">
                    <div className="text-[10px] uppercase tracking-wider text-primary/70 font-medium">Step 2 of 2 · Interest areas</div>
                    <h3 className="text-sm font-semibold text-foreground">Needs</h3>
                    <p className="text-xs text-muted-foreground">Tag the modules they're interested in.</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {needOptions.map((need) => (
                    <label key={need} className="flex items-center gap-1.5 text-xs cursor-pointer">
                      <Checkbox checked={needs.includes(need)} onCheckedChange={() => toggleNeed(need)} />
                      <span className="capitalize">{need}</span>
                    </label>
                  ))}
                </div>
              </div>

              {showFollowUp && (
                <div className="border-t pt-3 space-y-3">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <Checkbox checked={bookFollowUp} onCheckedChange={(c) => setBookFollowUp(!!c)} />
                    <span className="text-sm font-medium flex items-center gap-1.5">
                      <CalendarIcon className="h-3.5 w-3.5 text-primary" />
                      Schedule Follow-Up
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Info className="h-3.5 w-3.5 text-muted-foreground cursor-help" />
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-[220px] text-xs">
                          Creates an internal reminder visible in your notification bell. Calendar sync coming soon.
                        </TooltipContent>
                      </Tooltip>
                    </span>
                  </label>

                  {bookFollowUp && (
                    <div className="space-y-3 pl-6">
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                          <Label className="text-xs">Date</Label>
                          <Popover>
                            <PopoverTrigger asChild>
                              <Button variant="outline" className={cn("w-full justify-start text-left font-normal text-xs", !followUpDate && "text-muted-foreground")}>
                                <CalendarIcon className="mr-2 h-3.5 w-3.5" />
                                {followUpDate ? format(followUpDate, "PPP") : "Pick date"}
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent className="w-auto p-0" align="start">
                              <Calendar
                                mode="single"
                                selected={followUpDate}
                                onSelect={setFollowUpDate}
                                disabled={(date) => date < new Date()}
                                initialFocus
                                className={cn("p-3 pointer-events-auto")}
                              />
                            </PopoverContent>
                          </Popover>
                        </div>
                        <div className="space-y-1.5">
                          <Label className="text-xs">Time</Label>
                          <div className="flex items-center gap-1.5">
                            <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                            <Input type="time" value={followUpTime} onChange={(e) => setFollowUpTime(e.target.value)} className="text-xs" />
                          </div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                          <Label className="text-xs">Duration</Label>
                          <Select value={followUpDuration} onValueChange={setFollowUpDuration}>
                            <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="15">15 min</SelectItem>
                              <SelectItem value="30">30 min</SelectItem>
                              <SelectItem value="45">45 min</SelectItem>
                              <SelectItem value="60">1 hour</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <Label className="text-xs">Type</Label>
                          <Select value={meetingType} onValueChange={setMeetingType}>
                            <SelectTrigger className="text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="call">Phone Call</SelectItem>
                              <SelectItem value="video">Video Call</SelectItem>
                              <SelectItem value="in_person">In Person</SelectItem>
                              <SelectItem value="email">Email</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                      <p className="text-[10px] text-muted-foreground italic">
                        Calendar integrations (Google, Microsoft, Apple) coming soon via Settings.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <div className="flex gap-2">
                <Button variant="outline" className="flex-1" onClick={() => setStep(1)}>Back</Button>
                <Button className="flex-1" onClick={() => setStep(3)}>Next: Review</Button>
              </div>
            </div>
          )}

          {!isQuickMode && step === 3 && (
            <div className="space-y-4">
              <h3 className="text-sm font-semibold text-muted-foreground">REVIEW & SUBMIT</h3>

              <div className="glass-card rounded-lg p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-primary" />
                    <span className="text-sm font-semibold">AI Score: {scoring.score}/100</span>
                  </div>
                  <ClassificationBadge classification={classOverride || scoring.classification} />
                </div>
                <div className="flex flex-wrap gap-1">
                  {scoring.reasons.map((r) => (
                    <span key={r} className="text-[10px] bg-muted px-1.5 py-0.5 rounded">{r}</span>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Override Classification (optional)</Label>
                <Select value={classOverride} onValueChange={(v) => setClassOverride(v as LeadClassification)}>
                  <SelectTrigger><SelectValue placeholder="Use auto classification" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hot">Hot</SelectItem>
                    <SelectItem value="warm">Warm</SelectItem>
                    <SelectItem value="cold">Cold</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs">Conversation Notes</Label>
                <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Key takeaways from the conversation..." rows={3} />
              </div>

              {!voiceNoteUrl ? (
                <div className="space-y-1.5">
                  <Label className="text-xs flex items-center gap-1.5">
                    <Mic className="h-3.5 w-3.5 text-muted-foreground" />
                    Add Voice Note (optional)
                  </Label>
                  <VoiceNoteRecorder onTranscribed={handleVoiceTranscribed} leadClientId={leadClientId} />
                </div>
              ) : (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Mic className="h-3.5 w-3.5 text-primary" />
                  <span>Voice note attached</span>
                </div>
              )}

              {showFollowUp && bookFollowUp && followUpDate && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <CalendarIcon className="h-3.5 w-3.5 text-primary" />
                  <span>Follow-up: {format(followUpDate, "PPP")} at {followUpTime} ({followUpDuration} min {meetingType})</span>
                </div>
              )}

              <div className="text-xs text-muted-foreground space-y-1 border-t pt-3">
                <p><strong>Contact:</strong> {name} {title && `(${title})`} {company && `at ${company}`}</p>
                {email && <p><strong>Email:</strong> {email}</p>}
                {website && <p><strong>Website:</strong> {website}</p>}
                {budget && <p><strong>Budget:</strong> {budget.replace("_", " ")}</p>}
                {authority && <p><strong>Authority:</strong> {authority.replace("_", " ")}</p>}
                {needs.length > 0 && <p><strong>Needs:</strong> {needs.join(", ")}</p>}
                {timeline && <p><strong>Timeline:</strong> {timeline.replace("_", " ")}</p>}
              </div>

              <div className="flex gap-2">
                <Button variant="outline" className="flex-1" onClick={() => setStep(2)}>Back</Button>
                <Button className="flex-1" onClick={handleSubmit} disabled={createLead.isPending || savingOnDevice}>
                  {createLead.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                  {createLead.isPending || savingOnDevice ? "Saving…" : !navigator.onLine ? "Save Offline" : "Capture Lead"}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <BusinessCardScanner
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onExtracted={handleCardScanned}
        onSignInExpired={keepDraft}
        onSignInRestored={dropDraft}
      />
    </>
  );
}
