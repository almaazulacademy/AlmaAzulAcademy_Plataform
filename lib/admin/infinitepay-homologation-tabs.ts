/**
 * Coordenação entre abas da homologação (fase 4B-2, TEMPORÁRIA). Só navegador,
 * sem nada do servidor, para o painel e os testes usarem o mesmo código.
 *
 * - `createTabSync`: UM canal por página (BroadcastChannel). O ouvinte é
 *   removido e o canal fechado ao sair; avisar não cria canal novo.
 * - `runExclusive`: uma operação por vez entre abas (Web Locks). Sem suporte no
 *   navegador, roda direto — a trava da própria aba e o servidor continuam valendo.
 */

export const TAB_CHANNEL = "alma-azul-homologacao-4b";

export type ChannelLike = {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener(type: "message", listener: () => void): void;
  removeEventListener(type: "message", listener: () => void): void;
};
export type TabSync = { notify(): void; close(): void };

function browserChannel(): ChannelLike | null {
  return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(TAB_CHANNEL);
}

export function createTabSync(onChange: () => void, factory: () => ChannelLike | null = browserChannel): TabSync {
  let channel: ChannelLike | null = null;
  try {
    channel = factory();
  } catch {
    channel = null;
  }
  if (!channel) return { notify() {}, close() {} };
  const listener = () => onChange();
  channel.addEventListener("message", listener);
  let closed = false;
  return {
    notify() {
      if (closed) return;
      try { channel?.postMessage("mudou"); } catch { /* aba sem canal: segue sem avisar */ }
    },
    close() {
      if (closed) return;
      closed = true;
      channel?.removeEventListener("message", listener);
      channel?.close();
    },
  };
}

type LockLike = { request(name: string, options: { ifAvailable: boolean }, callback: (lock: unknown) => Promise<void>): Promise<unknown> };

function browserLocks(): LockLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { locks?: LockLike }).locks ?? null;
}

/** Roda `work` se nenhuma outra aba estiver operando; senão chama `onBusy`. */
export async function runExclusive(work: () => Promise<void>, onBusy: () => void, locks: LockLike | null = browserLocks()) {
  if (!locks) return work();
  await locks.request(TAB_CHANNEL, { ifAvailable: true }, async (lock) => {
    if (!lock) { onBusy(); return; }
    await work();
  });
}
