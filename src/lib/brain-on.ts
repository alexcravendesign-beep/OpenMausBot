import { useEffect, useState } from "react";

import { api } from "@/state/api";

let known: boolean | null = null;
let asking: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function setBrainOn(on: boolean): void {
  if (known === on) return;
  known = on;
  for (const listener of listeners) listener();
}

export function refreshBrainOn(): void {
  asking ??= api<{ enabled?: boolean }>("/api/brain", { background: true })
    .then((status) => { known = status.enabled === true; }, () => { known ??= false; })
    .finally(() => { asking = null; for (const listener of listeners) listener(); });
}

export function useBrainOn(): boolean {
  const [on, setOn] = useState(known ?? false);
  useEffect(() => {
    const listen = () => setOn(known ?? false);
    listeners.add(listen);
    if (known !== null) listen();
    else refreshBrainOn();
    return () => { listeners.delete(listen); };
  }, []);
  return on;
}
