// This device's registration for notifications. The browser and the server each keep their
// own copy; these functions bring both back in step when one of them lost it.
const toBytes = (b64) => {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};
const sameKey = (sub, key) => {
  const k = sub.options?.applicationServerKey;
  if (!k) return true; // the browser does not say: assume it is ours
  const a = new Uint8Array(k);
  return a.length === key.length && a.every((v, i) => v === key[i]);
};

// Makes sure this device is registered here and on the server.
// A subscription made with another server's key never works, so it is replaced.
export async function registerDevice({ manager, post, publicKey, device }) {
  const key = toBytes(publicKey);
  let sub = await manager.getSubscription();
  if (sub && !sameKey(sub, key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const { devices } = await post('push/subscribe', { subscription: sub.toJSON(), device });
  return { sub, devices };
}

// Registers the device and sends it a test. If the push service refuses the subscription
// (expired, for example), makes a new one and tries once more. Throws if it was not delivered.
export async function registerAndTest(ctx) {
  let status;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { sub } = await registerDevice(ctx);
    const r = await ctx.post('push/test', { endpoint: sub.endpoint });
    if (r.sent) return;
    status = r.status;
    // Not refused (no internet on the server, service down): the subscription is still good.
    if (!(status >= 400 && status < 500) || status === 429) break;
    await sub.unsubscribe();
    await ctx.post('push/unsubscribe', { endpoint: sub.endpoint });
  }
  throw new Error(status
    ? `O serviço de avisos do navegador recusou o teste (erro ${status}).`
    : 'O computador do Finanças não conseguiu falar com o serviço de avisos. Confira a internet dele e tente de novo.');
}
