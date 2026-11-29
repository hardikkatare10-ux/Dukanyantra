import { useEffect, useRef, useState } from "react";
import { registerSW } from "virtual:pwa-register";

export default function PwaUpdatePrompt() {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const updateWorkerRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    const updateWorker = registerSW({
      immediate: true,
      onNeedRefresh: () => setUpdateAvailable(true),
      onRegisterError: (error) => console.error("Service worker registration failed:", error),
    });
    updateWorkerRef.current = updateWorker;
  }, []);

  if (!updateAvailable) return null;

  return (
    <div role="status" aria-live="polite" className="fixed bottom-4 right-4 z-[100] max-w-sm rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-900 shadow-xl">
      <p className="font-semibold">Dukan Yantra has an update ready.</p>
      <p className="mt-1 text-slate-600">Refresh to apply it. Your locally saved data will remain on this device.</p>
      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          className="rounded-lg px-3 py-2 text-slate-600 hover:bg-slate-100"
          onClick={() => setUpdateAvailable(false)}
        >
          Later
        </button>
        <button
          type="button"
          className="rounded-lg bg-blue-700 px-3 py-2 font-semibold text-white hover:bg-blue-800"
          onClick={() => void updateWorkerRef.current?.(true)}
        >
          Refresh now
        </button>
      </div>
    </div>
  );
}
