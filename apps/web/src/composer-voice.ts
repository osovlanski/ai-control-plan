import { useEffect, useRef, useState } from "react";

// The Web Speech API is not part of every browser's DOM typings or implementation.
interface SpeechResult { isFinal: boolean; 0: { transcript: string } }
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionConstructor = new () => Recognition;
function recognitionConstructor(): RecognitionConstructor | undefined {
  const w = window as Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

/** Final transcripts only. A cancelled/hidden composer cannot receive stale results. */
export function useComposerVoice(active: boolean, onText: (text: string) => void) {
  const instance = useRef<Recognition | null>(null);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [language, setLanguage] = useState(() => navigator.language.toLowerCase().startsWith("he") ? "he-IL" : "en-US");
  const supported = typeof recognitionConstructor() === "function";
  const abort = () => {
    const current = instance.current;
    instance.current = null;
    if (current) {
      current.onresult = current.onerror = current.onend = null;
      try { current.abort(); } catch { /* already ended */ }
    }
    setListening(false);
  };
  useEffect(() => {
    if (!active) abort();
    const hidden = () => { if (document.hidden) abort(); };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      abort();
    };
  }, [active]);

  const toggle = () => {
    if (instance.current) {
      try { instance.current.stop(); } catch { abort(); }
      return;
    }
    const Constructor = recognitionConstructor();
    if (!Constructor || !active) return;
    setError(null);
    try {
      const recognition = new Constructor();
      instance.current = recognition;
      recognition.lang = language;
      recognition.continuous = true;
      recognition.interimResults = false;
      recognition.onresult = event => {
        if (instance.current !== recognition) return;
        const parts: string[] = [];
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          if (result?.isFinal) parts.push(result[0].transcript.trim());
        }
        const text = parts.filter(Boolean).join(" ");
        if (text) onText(text);
      };
      recognition.onerror = event => {
        if (instance.current !== recognition) return;
        abort();
        if (event.error !== "aborted") setError(event.error === "not-allowed" || event.error === "service-not-allowed"
          ? "Microphone access was denied. You can still type your mission."
          : "Voice dictation ended. You can retry or type your mission.");
      };
      recognition.onend = () => {
        if (instance.current !== recognition) return;
        instance.current = null;
        setListening(false);
      };
      recognition.start();
      setListening(true);
    } catch {
      abort();
      setError("Voice dictation could not start. You can still type your mission.");
    }
  };
  return { supported, listening, error, language, setLanguage, toggle, abort };
}
