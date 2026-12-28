import { useState, useRef, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Mic, Square, Loader2, Play, Pause, Send, Trash2, WifiOff } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { toast } from "sonner";
import { audioFormat, newId, queueVoiceNoteOffline, voiceNotePath, wasAlreadyUploaded } from "@/lib/offlineQueue";
import { callFunction } from "@/lib/callFunction";

interface TranscriptionResult {
  transcription: string;
  extracted_name?: string;
  extracted_company?: string;
  extracted_needs?: string;
  extracted_timeline?: string;
  summary?: string;
}

interface VoiceNoteRecorderProps {
  onTranscribed: (result: TranscriptionResult, voiceNoteUrl: string) => void;
  leadClientId: string;
}

const OFFLINE_PENDING_URL = "offline-pending";
const OFFLINE_PENDING_MSG = "[Voice note pending — will upload and transcribe when online]";
const TIMEOUT_MS = 20_000;

// iPhones before iOS 18.4 can only record MP4 audio; everything else records WebM.
const pickMimeType = () =>
  ["audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported?.(type));

function blobToBase64Async(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, controller: AbortController): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      controller.abort();
      const e = new Error("Request timed out");
      (e as any).name = "TimeoutError";
      reject(e);
    }, ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

export function VoiceNoteRecorder({ onTranscribed, leadClientId }: VoiceNoteRecorderProps) {
  const { user } = useAuth();
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [duration, setDuration] = useState(0);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [playing, setPlaying] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const noteIdRef = useRef(newId());

  const startRecording = useCallback(async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      toast.error("Microphone access denied. Please allow microphone access.");
      return;
    }
    try {
      const mimeType = pickMimeType();
      const mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      mediaRecorderRef.current = mediaRecorder;
      chunksRef.current = [];

      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      mediaRecorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const audioBlob = new Blob(chunksRef.current, { type: mediaRecorder.mimeType || mimeType || "audio/webm" });
        noteIdRef.current = newId();
        setRecordedBlob(audioBlob);
        if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = URL.createObjectURL(audioBlob);
      };

      mediaRecorder.start(250);
      setRecording(true);
      setRecordedBlob(null);
      setDuration(0);
      timerRef.current = setInterval(() => setDuration((d) => d + 1), 1000);
    } catch (error) {
      console.error("Recording could not start:", error);
      stream.getTracks().forEach((t) => t.stop());
      toast.error("This phone can't record voice notes here. Please type your notes instead.");
    }
  }, []);

  const stopRecording = useCallback(() => {
    mediaRecorderRef.current?.stop();
    setRecording(false);
    if (timerRef.current) clearInterval(timerRef.current);
  }, []);

  const togglePlayback = useCallback(() => {
    if (!audioUrlRef.current) return;

    if (playing) {
      audioRef.current?.pause();
      setPlaying(false);
    } else {
      if (!audioRef.current) {
        audioRef.current = new Audio(audioUrlRef.current);
        audioRef.current.onended = () => setPlaying(false);
      } else {
        audioRef.current.src = audioUrlRef.current;
      }
      audioRef.current.play();
      setPlaying(true);
    }
  }, [playing]);

  const discardRecording = useCallback(() => {
    audioRef.current?.pause();
    setPlaying(false);
    setRecordedBlob(null);
    setDuration(0);
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    audioRef.current = null;
  }, []);

  const submitRecording = useCallback(async () => {
    if (!recordedBlob) return;
    await processRecording(recordedBlob);
  }, [recordedBlob, user, leadClientId]);

  const fallbackToOfflineQueue = async (audioBlob: Blob, reason: "offline" | "slow") => {
    if (!user) return;
    try {
      await queueVoiceNoteOffline(audioBlob, user.id, leadClientId, noteIdRef.current);
      toast(
        reason === "slow"
          ? "Slow connection — voice note saved on device, will upload when stable."
          : "You're offline — voice note saved locally and will sync when you're back online.",
        { icon: <WifiOff className="h-4 w-4" /> }
      );
      onTranscribed({ transcription: OFFLINE_PENDING_MSG }, OFFLINE_PENDING_URL);
      discardRecording();
    } catch {
      toast.error("Failed to save voice note offline");
    }
  };

  const processRecording = async (audioBlob: Blob) => {
    if (!user) return;
    setTranscribing(true);

    try {
      if (!navigator.onLine) {
        await fallbackToOfflineQueue(audioBlob, "offline");
        return;
      }

      // Upload with 20s timeout
      const fileName = voiceNotePath(user.id, leadClientId, noteIdRef.current, audioBlob);
      const uploadController = new AbortController();
      let uploadErr: any = null;
      try {
        const uploadPromise = supabase.storage
          .from("voice-notes")
          .upload(fileName, audioBlob, { contentType: audioBlob.type });
        const { error } = await withTimeout(uploadPromise, TIMEOUT_MS, uploadController);
        uploadErr = wasAlreadyUploaded(error) ? null : error;
      } catch (e: any) {
        uploadErr = e;
      }

      if (uploadErr) {
        if (
          !navigator.onLine ||
          uploadErr.name === "TimeoutError" ||
          uploadErr.name === "AbortError" ||
          uploadErr instanceof TypeError ||
          (uploadErr.message || "").toLowerCase().includes("fetch")
        ) {
          await fallbackToOfflineQueue(audioBlob, navigator.onLine ? "slow" : "offline");
          return;
        }
        throw uploadErr;
      }

      const { data: urlData } = await supabase.storage
        .from("voice-notes")
        .createSignedUrl(fileName, 60 * 60 * 24 * 365);
      const voiceNoteUrl = urlData?.signedUrl || fileName;

      const audioBase64 = await blobToBase64Async(audioBlob);

      // Transcribe with 20s timeout
      const transcribeController = new AbortController();
      const response = await withTimeout(
        callFunction("transcribe-voice", { audioBase64, format: audioFormat(audioBlob) }, { signal: transcribeController.signal }),
        TIMEOUT_MS,
        transcribeController
      );

      if (!response.ok) {
        // The recording is already uploaded: keep it on the lead even without its text.
        console.error("Transcription failed:", response.status);
        onTranscribed({ transcription: "[Voice note saved, but it could not be turned into text]" }, voiceNoteUrl);
        discardRecording();
        toast.warning("Voice note saved, but it couldn't be turned into text. Please type the key points.");
        return;
      }

      const result: TranscriptionResult = await response.json();
      onTranscribed(result, voiceNoteUrl);
      discardRecording();
      toast.success("Voice note transcribed!");
    } catch (error: any) {
      console.error("Voice note error:", error);
      const isNetwork =
        error?.name === "TimeoutError" ||
        error?.name === "AbortError" ||
        error instanceof TypeError ||
        !navigator.onLine;
      if (isNetwork) {
        await fallbackToOfflineQueue(audioBlob, navigator.onLine ? "slow" : "offline");
      } else {
        toast.error(error.message || "Failed to process voice note");
      }
    } finally {
      setTranscribing(false);
    }
  };

  const formatDuration = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;

  if (transcribing) {
    return (
      <div className="flex items-center gap-2 p-3 rounded-lg bg-muted/50 border">
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
        <span className="text-xs text-muted-foreground">Transcribing voice note…</span>
      </div>
    );
  }

  if (recordedBlob) {
    return (
      <div className="flex items-center gap-2 p-3 rounded-lg bg-muted/50 border">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={togglePlayback}
          className="gap-1.5 h-8 w-8 p-0"
        >
          {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </Button>
        <span className="text-xs text-muted-foreground">{formatDuration(duration)} recorded</span>
        <div className="flex items-center gap-1 ml-auto">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={discardRecording}
            className="gap-1 h-8 text-destructive hover:text-destructive"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span className="text-xs">Discard</span>
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={submitRecording}
            className="gap-1 h-8"
          >
            <Send className="h-3.5 w-3.5" />
            <span className="text-xs">Transcribe</span>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2">
      {recording ? (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          onClick={stopRecording}
          className="gap-1.5"
        >
          <Square className="h-3.5 w-3.5" />
          Stop ({formatDuration(duration)})
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={startRecording}
          className="gap-1.5"
        >
          <Mic className="h-3.5 w-3.5" />
          Voice Note
        </Button>
      )}
      {recording && (
        <div className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-destructive animate-pulse" />
          <span className="text-xs text-muted-foreground">Recording</span>
        </div>
      )}
    </div>
  );
}
