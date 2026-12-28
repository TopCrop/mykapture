import { useState, useRef, useCallback, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Camera, Upload, Loader2, Check, X, Video, CircleDot, WifiOff, QrCode, Download } from "lucide-react";
import { toast } from "sonner";
import jsQR from "jsqr";
import { supabase } from "@/integrations/supabase/client";
import { useOrg } from "@/hooks/useOrg";
import { callFunction } from "@/lib/callFunction";
import { toCardJpeg, visibleRegion } from "@/lib/cardImage";

interface ExtractedContact {
  name?: string;
  title?: string;
  company?: string;
  email?: string;
  phone?: string;
  website?: string;
}

interface BusinessCardScannerProps {
  open: boolean;
  onClose: () => void;
  onExtracted: (contact: ExtractedContact) => void;
  /** The sign-in expired while reading a card: keep the rep's unsaved lead safe. */
  onSignInExpired?: () => void;
  onSignInRestored?: () => void;
}

// Parse vCard text into ExtractedContact
function parseVCard(text: string): ExtractedContact {
  const contact: ExtractedContact = {};
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper.startsWith("FN:") || upper.startsWith("FN;")) {
      contact.name = line.substring(line.indexOf(":") + 1).trim();
    } else if (upper.startsWith("TITLE:") || upper.startsWith("TITLE;")) {
      contact.title = line.substring(line.indexOf(":") + 1).trim();
    } else if (upper.startsWith("ORG:") || upper.startsWith("ORG;")) {
      contact.company = line.substring(line.indexOf(":") + 1).split(";")[0].trim();
    } else if (upper.startsWith("EMAIL") && line.includes(":")) {
      contact.email = line.substring(line.indexOf(":") + 1).trim();
    } else if (upper.startsWith("TEL") && line.includes(":")) {
      contact.phone = line.substring(line.indexOf(":") + 1).trim();
    } else if (upper.startsWith("URL") && line.includes(":")) {
      contact.website = line.substring(line.indexOf(":") + 1).trim();
    } else if (!contact.name && (upper.startsWith("N:") || upper.startsWith("N;"))) {
      // N:Last;First;Middle;Prefix;Suffix
      const parts = line.substring(line.indexOf(":") + 1).split(";");
      const firstName = parts[1]?.trim() || "";
      const lastName = parts[0]?.trim() || "";
      contact.name = `${firstName} ${lastName}`.trim();
    }
  }
  return contact;
}

// Parse QR code content into ExtractedContact
function parseQRContent(content: string): { contact: ExtractedContact; source: string } {
  const trimmed = content.trim();

  // vCard detection
  if (trimmed.toUpperCase().startsWith("BEGIN:VCARD")) {
    return { contact: parseVCard(trimmed), source: "vCard" };
  }

  // URL detection
  try {
    const url = new URL(trimmed);
    const hostname = url.hostname.toLowerCase();

    // LinkedIn
    if (hostname.includes("linkedin.com")) {
      const inMatch = url.pathname.match(/\/in\/([^/?]+)/);
      const name = inMatch
        ? inMatch[1].replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
        : undefined;
      return { contact: { name, website: trimmed }, source: "LinkedIn" };
    }

    // Lusha
    if (hostname.includes("lusha.com") || hostname.includes("lusha.co")) {
      return { contact: { website: trimmed }, source: "Lusha" };
    }

    // Generic URL
    return { contact: { website: trimmed }, source: "URL" };
  } catch {
    // Not a URL — treat as plain text
  }

  // MECARD format: MECARD:N:Name;TEL:123;EMAIL:a@b.com;;
  if (trimmed.toUpperCase().startsWith("MECARD:")) {
    const contact: ExtractedContact = {};
    const fields = trimmed.substring(7).split(";");
    for (const field of fields) {
      const [key, ...rest] = field.split(":");
      const value = rest.join(":").trim();
      if (!value) continue;
      switch (key?.toUpperCase()) {
        case "N": contact.name = value.replace(/,/g, " ").trim(); break;
        case "TEL": contact.phone = value; break;
        case "EMAIL": contact.email = value; break;
        case "ORG": contact.company = value; break;
        case "URL": contact.website = value; break;
        case "TITLE": contact.title = value; break;
      }
    }
    return { contact, source: "MECARD" };
  }

  // Plain text fallback
  return { contact: {}, source: "text" };
}

// Load an uploaded photo and prepare it for card reading
function prepareUpload(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => {
      img.onload = () => resolve(toCardJpeg(img, { x: 0, y: 0, width: img.width, height: img.height }));
      img.onerror = () => reject(new Error("Failed to load image"));
      img.src = reader.result as string;
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

// After this long the rep can start typing while the card is still being read.
const OFFER_TYPING_AFTER_MS = 6_000;
const SCAN_LIMIT_MS = 30_000;

/** Adds what the card says to what the rep typed. Typed details always win. */
export function fillEmptyFields(typed: ExtractedContact, fromCard: ExtractedContact): ExtractedContact {
  const filled = { ...fromCard };
  for (const [key, value] of Object.entries(typed)) {
    if (value?.trim()) filled[key as keyof ExtractedContact] = value;
  }
  return filled;
}

function downloadPreview(dataUrl: string, contact?: { name?: string; company?: string } | null) {
  try {
    const raw = contact?.company || contact?.name || `${Date.now()}`;
    const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `${Date.now()}`;
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `business-card-${slug}.jpg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } catch (e) {
    console.warn("Auto-save card failed:", e);
  }
}

export function BusinessCardScanner({ open, onClose, onExtracted, onSignInExpired, onSignInRestored }: BusinessCardScannerProps) {
  const { orgId } = useOrg();
  const [scanning, setScanning] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractedContact | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [manualMode, setManualMode] = useState(false);
  const [manualContact, setManualContact] = useState<ExtractedContact>({});
  const [qrMode, setQrMode] = useState(false);
  const [qrSource, setQrSource] = useState<string | null>(null);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [isOnline, setIsOnline] = useState(typeof navigator !== "undefined" ? navigator.onLine : true);

  useEffect(() => {
    const update = () => setIsOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const qrFileInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const qrAnimFrameRef = useRef<number | null>(null);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scanRef = useRef<AbortController | null>(null);
  const typingRef = useRef(false);
  typingRef.current = manualMode;

  /** Stops the current card reading and ignores whatever it still returns. */
  const cancelScan = () => {
    const scan = scanRef.current;
    scanRef.current = null;
    scan?.abort();
    setScanning(false);
    setScanStatus(null);
  };

  const autoSaveIfEnabled = (dataUrl: string, contact?: ExtractedContact | null) => {
    if (localStorage.getItem("kapture.autoSaveCards") !== "false") {
      downloadPreview(dataUrl, contact ?? null);
    }
  };

  const stopCamera = useCallback(() => {
    if (qrAnimFrameRef.current) {
      cancelAnimationFrame(qrAnimFrameRef.current);
      qrAnimFrameRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  }, []);

  const startCamera = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        // An ideal far above any phone camera makes the browser pick its largest size.
        video: { facingMode: "environment", width: { ideal: 4096 }, height: { ideal: 4096 } },
      });
      streamRef.current = stream;
      setCameraActive(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      });
    } catch (err: any) {
      console.error("Camera error:", err);
      toast.error("Could not access camera. Please allow camera permissions or use Upload instead.");
    }
  }, []);

  // QR scanning loop using requestAnimationFrame
  const startQrScanLoop = useCallback(() => {
    const scan = () => {
      const video = videoRef.current;
      if (!video || video.readyState < video.HAVE_ENOUGH_DATA) {
        qrAnimFrameRef.current = requestAnimationFrame(scan);
        return;
      }

      if (!qrCanvasRef.current) {
        qrCanvasRef.current = document.createElement("canvas");
      }
      const canvas = qrCanvasRef.current;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(video, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(imageData.data, imageData.width, imageData.height, {
        inversionAttempts: "dontInvert",
      });

      if (code) {
        stopCamera();
        handleQrDetected(code.data);
        return;
      }

      qrAnimFrameRef.current = requestAnimationFrame(scan);
    };
    qrAnimFrameRef.current = requestAnimationFrame(scan);
  }, [stopCamera]);

  const startQrCamera = useCallback(async () => {
    setQrMode(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      streamRef.current = stream;
      setCameraActive(true);
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          // Start scanning once video is playing
          videoRef.current.onplaying = () => {
            startQrScanLoop();
          };
        }
      });
    } catch (err: any) {
      console.error("Camera error:", err);
      toast.error("Could not access camera. Please allow camera permissions or upload a QR code image.");
      setQrMode(false);
    }
  }, [startQrScanLoop]);

  const handleQrDetected = async (data: string) => {
    const { contact, source } = parseQRContent(data);
    setQrSource(source);

    const hasFields = Object.values(contact).some(Boolean);

    if (source === "LinkedIn") {
      // Try Proxycurl enrichment first if org has it enabled.
      if (orgId) {
        try {
          setScanStatus("Enriching LinkedIn profile...");
          const { data: enrichRes, error } = await supabase.functions.invoke("enrich-linkedin", {
            body: { linkedin_url: data, org_id: orgId },
          });
          setScanStatus(null);
          if (!error && enrichRes?.enriched && enrichRes.contact) {
            setResult(enrichRes.contact as ExtractedContact);
            toast.success("LinkedIn profile enriched automatically");
            return;
          }
        } catch (err) {
          console.warn("LinkedIn enrichment failed:", err);
          setScanStatus(null);
        }
      }
      // Fallback: pre-fill website + manual mode
      setManualContact(contact);
      setManualMode(true);
      toast.success("LinkedIn link detected — complete the remaining details.");
      return;
    }

    if (hasFields) {
      if (source === "vCard" || source === "MECARD") {
        setResult(contact);
        toast.success(`QR code decoded (${source}) — contact info extracted!`);
      } else {
        // URL-based (Lusha, etc.): pre-fill manual form
        setManualContact(contact);
        setManualMode(true);
        toast.success(`${source} link detected! Complete the remaining details.`);
      }
    } else {
      toast.info("QR code detected but no contact info found. Content: " + data.substring(0, 100));
      setManualMode(true);
      setManualContact({});
    }
  };

  const handleQrFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = "";

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imageData.data, imageData.width, imageData.height);

        if (code) {
          setQrMode(true);
          handleQrDetected(code.data);
        } else {
          toast.error("No QR code found in the uploaded image. Try a clearer image.");
        }
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  };

  const capturePhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const dataUrl = toCardJpeg(
      video,
      visibleRegion(video.videoWidth, video.videoHeight, video.clientWidth, video.clientHeight)
    );
    stopCamera();
    setPreview(dataUrl);
    processBase64(dataUrl);
  };

  const enterManualMode = (message: string) => {
    setManualMode(true);
    setScanning(false);
    setResult(null);
    toast.warning(message, { icon: <WifiOff className="h-4 w-4" /> });
  };

  const processBase64 = async (dataUrl: string) => {
    if (!navigator.onLine) {
      // Keep the photo preview so the rep can copy details from it on screen.
      autoSaveIfEnabled(dataUrl, null);
      enterManualMode("No connection — card photo saved to device. Please enter the lead details manually.");
      return;
    }

    cancelScan();
    const controller = new AbortController();
    scanRef.current = controller;
    const isCurrent = () => scanRef.current === controller;
    const timeout = setTimeout(() => controller.abort(), SCAN_LIMIT_MS);
    const offerTyping = setTimeout(() => {
      if (isCurrent()) setManualMode(true);
    }, OFFER_TYPING_AFTER_MS);

    setScanning(true);
    setResult(null);
    setScanStatus("Reading the card...");
    try {
      const base64 = dataUrl.split(",")[1];
      const response = await callFunction(
        "scan-business-card",
        { imageBase64: base64 },
        { signal: controller.signal, onSignInExpired, onSignInRestored }
      );

      if (!isCurrent()) return;

      if (response.status === 401) {
        // Still refused after refreshing: always keep the photo, whatever the auto-save setting.
        downloadPreview(dataUrl);
        setScanStatus(null);
        enterManualMode("Your sign-in has expired — card photo saved to device. Enter the details manually.");
        return;
      }

      if (!response.ok) {
        const err = await response.json().catch(() => ({ error: "Scan failed" }));
        console.error("Scan response error:", response.status, err);
        throw new Error(err.error || "Scan failed");
      }

      const data = await response.json();
      if (!isCurrent()) return;
      if (typingRef.current) {
        setManualContact((typed) => fillEmptyFields(typed, data.contact));
        toast.success("Card read. The empty details are filled in.");
      } else {
        setResult(data.contact);
        toast.success("Business card scanned successfully!");
      }
      setScanStatus(null);
      // Auto-save scanned card to device (user-controllable in Profile settings)
      autoSaveIfEnabled(dataUrl, data.contact);
    } catch (error: any) {
      if (!isCurrent()) return;
      console.error("Scanner error:", error);
      setScanStatus(null);
      const isNetworkErr = error instanceof TypeError || error.name === "TypeError";
      const isTimeout = error.name === "AbortError";
      if (isNetworkErr || isTimeout) {
        // Keep preview visible so rep can read details from the photo while entering manually.
        autoSaveIfEnabled(dataUrl, null);
        enterManualMode("Connection too slow for AI scanning — please enter details manually.");
      } else {
        autoSaveIfEnabled(dataUrl, null);
        enterManualMode("The card couldn't be read. Please type the details from the photo.");
      }
    } finally {
      clearTimeout(timeout);
      clearTimeout(offerTyping);
      if (isCurrent()) {
        scanRef.current = null;
        setScanning(false);
      }
    }
  };


  const processImage = async (file: File) => {
    try {
      const dataUrl = await prepareUpload(file);
      setPreview(dataUrl);
      processBase64(dataUrl);
    } catch (error: any) {
      toast.error("Failed to process image");
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processImage(file);
    e.target.value = "";
  };

  const handleUseContact = () => {
    if (manualMode) {
      onExtracted(manualContact);
      handleClose();
    } else if (result) {
      onExtracted(result);
      handleClose();
    }
  };

  const handleClose = () => {
    stopCamera();
    cancelScan();
    setPreview(null);
    setResult(null);
    setManualMode(false);
    setManualContact({});
    setQrMode(false);
    setQrSource(null);
    onClose();
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (qrAnimFrameRef.current) {
        cancelAnimationFrame(qrAnimFrameRef.current);
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const dialogTitle = qrMode ? "Scan QR Code" : "Scan Business Card";
  const dialogDesc = qrMode
    ? "Point your camera at a QR code (LinkedIn, Lusha, vCard) or upload an image."
    : "Take a photo or upload an image of a business card to extract contact information.";

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) handleClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {qrMode ? (
              <QrCode className="h-5 w-5 text-primary" />
            ) : (
              <Camera className="h-5 w-5 text-primary" />
            )}
            {dialogTitle}
          </DialogTitle>
          <DialogDescription>{dialogDesc}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!isOnline && !qrMode && (
            <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
              <WifiOff className="h-4 w-4 mt-0.5 text-warning shrink-0" />
              <span>
                No connection — AI card scanning is unavailable. You can photograph the card for your records and enter details manually.
              </span>
            </div>
          )}

          {/* Camera viewfinder */}
          {cameraActive && (
            <div className="relative rounded-lg overflow-hidden border bg-black">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="w-full max-h-64 object-cover"
              />
              <div className="absolute inset-0 pointer-events-none">
                {qrMode ? (
                  <>
                    {/* QR scanning overlay — centered crosshair style */}
                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="w-48 h-48 border-2 border-primary/60 rounded-xl relative">
                        <div className="absolute top-0 left-0 w-8 h-8 border-t-3 border-l-3 border-primary rounded-tl-xl" />
                        <div className="absolute top-0 right-0 w-8 h-8 border-t-3 border-r-3 border-primary rounded-tr-xl" />
                        <div className="absolute bottom-0 left-0 w-8 h-8 border-b-3 border-l-3 border-primary rounded-bl-xl" />
                        <div className="absolute bottom-0 right-0 w-8 h-8 border-b-3 border-r-3 border-primary rounded-br-xl" />
                      </div>
                    </div>
                    {/* Scanning indicator */}
                    <div className="absolute top-3 left-0 right-0 flex justify-center">
                      <span className="bg-background/80 text-xs text-primary px-3 py-1 rounded-full flex items-center gap-1.5">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Scanning for QR code…
                      </span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="absolute inset-4 border-2 border-primary/40 rounded-lg" />
                    <div className="absolute top-4 left-4 w-6 h-6 border-t-2 border-l-2 border-primary rounded-tl-lg" />
                    <div className="absolute top-4 right-4 w-6 h-6 border-t-2 border-r-2 border-primary rounded-tr-lg" />
                    <div className="absolute bottom-4 left-4 w-6 h-6 border-b-2 border-l-2 border-primary rounded-bl-lg" />
                    <div className="absolute bottom-4 right-4 w-6 h-6 border-b-2 border-r-2 border-primary rounded-br-lg" />
                  </>
                )}
              </div>
              <div className="absolute bottom-3 left-0 right-0 flex justify-center gap-3">
                {!qrMode && (
                  <Button size="sm" onClick={capturePhoto} className="gap-1.5 shadow-lg">
                    <CircleDot className="h-4 w-4" /> Capture
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={() => { stopCamera(); setQrMode(false); }} className="shadow-lg">
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* Initial buttons */}
          {!preview && !scanning && !cameraActive && !manualMode && !result && (
            <div className="flex flex-col gap-3">
              <Button
                variant="outline"
                className="h-24 border-dashed flex flex-col gap-2"
                onClick={startCamera}
              >
                <Video className="h-6 w-6 text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Take Photo</span>
              </Button>
              <Button
                variant="outline"
                className="h-24 border-dashed flex flex-col gap-2"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload className="h-6 w-6 text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Upload Image</span>
              </Button>
              <div className="relative">
                <div className="absolute inset-0 flex items-center">
                  <span className="w-full border-t border-border" />
                </div>
                <div className="relative flex justify-center text-xs uppercase">
                  <span className="bg-background px-2 text-muted-foreground">or scan a QR code</span>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Button
                  variant="outline"
                  className="h-20 border-dashed flex flex-col gap-2"
                  onClick={startQrCamera}
                >
                  <QrCode className="h-6 w-6 text-muted-foreground" />
                  <span className="text-xs text-muted-foreground">Scan QR Code</span>
                </Button>
                <Button
                  variant="outline"
                  className="h-20 border-dashed flex flex-col gap-2"
                  onClick={() => qrFileInputRef.current?.click()}
                >
                  <Upload className="h-5 w-5 text-muted-foreground" />
                  <span className="text-xs text-muted-foreground">Upload QR Image</span>
                </Button>
              </div>
              <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleFileChange} />
              <input ref={qrFileInputRef} type="file" accept="image/*" className="hidden" onChange={handleQrFileUpload} />
            </div>
          )}

          {preview && (
            <div className="rounded-lg overflow-hidden border">
              <img src={preview} alt="Business card" className="w-full object-contain max-h-48" />
            </div>
          )}

          {scanning && !manualMode && (
            <div className="flex flex-col items-center gap-3 py-8">
              <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
              <p className="text-sm text-muted-foreground animate-pulse">
                {scanStatus ?? "Extracting contact info…"}
              </p>
              <Button size="sm" variant="outline" onClick={() => setManualMode(true)}>
                Type it in instead
              </Button>
            </div>
          )}





          {/* Manual entry form (offline fallback or QR URL pre-fill) */}
          {manualMode && (
            <div className="glass-card rounded-lg p-4 space-y-3">
              <h4 className="text-sm font-semibold flex items-center gap-1.5">
                {qrMode ? (
                  <>
                    <QrCode className="h-4 w-4 text-primary" />
                    {qrSource ? `${qrSource} Link Detected` : "Complete Details"}
                  </>
                ) : (
                  <>
                    {scanning ? (
                      <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    ) : (
                      <Check className="h-4 w-4 text-primary" />
                    )}
                    {scanning ? "Still reading the card. Start typing, it fills what's empty." : "Card details"}
                  </>
                )}
              </h4>
              {qrMode && manualContact.website && (
                <p className="text-xs text-muted-foreground break-all">
                  <strong>Link:</strong> {manualContact.website}
                </p>
              )}
              <div className="space-y-2">
                <div>
                  <Label className="text-xs">Name</Label>
                  <Input
                    placeholder="Full name"
                    value={manualContact.name || ""}
                    onChange={(e) => setManualContact((c) => ({ ...c, name: e.target.value }))}
                  />
                </div>
                <div>
                  <Label className="text-xs">Title</Label>
                  <Input
                    placeholder="Job title"
                    value={manualContact.title || ""}
                    onChange={(e) => setManualContact((c) => ({ ...c, title: e.target.value }))}
                  />
                </div>
                <div>
                  <Label className="text-xs">Company</Label>
                  <Input
                    placeholder="Company name"
                    value={manualContact.company || ""}
                    onChange={(e) => setManualContact((c) => ({ ...c, company: e.target.value }))}
                  />
                </div>
                <div>
                  <Label className="text-xs">Email</Label>
                  <Input
                    type="email"
                    placeholder="Email address"
                    value={manualContact.email || ""}
                    onChange={(e) => setManualContact((c) => ({ ...c, email: e.target.value }))}
                  />
                </div>
                <div>
                  <Label className="text-xs">Phone</Label>
                  <Input
                    type="tel"
                    placeholder="Phone number"
                    value={manualContact.phone || ""}
                    onChange={(e) => setManualContact((c) => ({ ...c, phone: e.target.value }))}
                  />
                </div>
                {!qrMode && (
                  <div>
                    <Label className="text-xs">Website</Label>
                    <Input
                      placeholder="Website"
                      value={manualContact.website || ""}
                      onChange={(e) => setManualContact((c) => ({ ...c, website: e.target.value }))}
                    />
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <Button size="sm" className="flex-1" onClick={handleUseContact}>
                  Use This Contact
                </Button>
                <Button size="sm" variant="outline" onClick={() => { cancelScan(); setManualMode(false); setManualContact({}); setPreview(null); setQrMode(false); setQrSource(null); }}>
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {result && (
            <div className="glass-card rounded-lg p-4 space-y-2">
              <h4 className="text-sm font-semibold flex items-center gap-1.5">
                <Check className="h-4 w-4 text-green-500" /> 
                {qrMode ? `QR Code Decoded (${qrSource})` : "Extracted Info"}
              </h4>
              <div className="text-xs space-y-1 text-muted-foreground">
                {result.name && <p><strong>Name:</strong> {result.name}</p>}
                {result.title && <p><strong>Title:</strong> {result.title}</p>}
                {result.company && <p><strong>Company:</strong> {result.company}</p>}
                {result.email && <p><strong>Email:</strong> {result.email}</p>}
                {result.phone && <p><strong>Phone:</strong> {result.phone}</p>}
                {result.website && <p><strong>Website:</strong> {result.website}</p>}
              </div>
              <div className="flex gap-2 pt-2">
                <Button size="sm" className="flex-1" onClick={handleUseContact}>
                  Use This Contact
                </Button>
                {preview && (
                  <Button size="sm" variant="outline" onClick={() => downloadPreview(preview, result)}>
                    <Download className="h-3.5 w-3.5 mr-1" /> Save Photo
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => { setPreview(null); setResult(null); setQrMode(false); setQrSource(null); }}>
                  Rescan
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
