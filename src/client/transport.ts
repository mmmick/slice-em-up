import { joinRoom } from 'trystero';
import type { NetMsg, StateMeta, Transport, TransportHandlers } from '../net/session';

const APP_ID = 'slice-em-up.mmmick.v1';

/** WebRTC P2P transport via Trystero (Nostr relays for signalling; no game server). */
export class TrysteroTransport implements Transport {
  private readonly room;
  private readonly msg;
  private readonly st;
  error = '';

  constructor(readonly roomCode: string) {
    this.room = joinRoom({ appId: APP_ID, maxReceiveBytes: 32 * 1024 * 1024 }, roomCode);
    this.msg = this.room.makeAction<string>('m');
    this.st = this.room.makeAction<Uint8Array>('s');
    this.room.onError((e) => {
      this.error = e.code;
      console.warn('[net]', e.code, e.message);
    });
  }

  listen(h: TransportHandlers): void {
    this.msg.onMessage((data, ctx) => {
      try {
        h.message(ctx.peerId, JSON.parse(data) as NetMsg);
      } catch {
        /* ignore malformed */
      }
    });
    this.st.onMessage((data, ctx) => {
      if (data instanceof Uint8Array) h.state(ctx.peerId, ctx.metadata as unknown as StateMeta, data);
    });
    this.room.onPeerJoin(({ peerId }) => h.peerJoin(peerId), { replay: true });
    this.room.onPeerLeave(({ peerId }) => h.peerLeave(peerId));
  }

  send(to: string, msg: NetMsg): void {
    void this.msg.send(JSON.stringify(msg), { target: to }).catch(() => {});
  }

  sendState(to: string, meta: StateMeta, data: Uint8Array): void {
    void this.st.send(data, { target: to, metadata: JSON.parse(JSON.stringify(meta)) }).catch(() => {});
  }

  leave(): void {
    void this.room.leave();
  }
}

export function newRoomCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}
