window.academyProof = async function (base) {
  const response = await fetch(base + '/api/forms/challenge', {cache:'no-store', signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw new Error('Browser check unavailable');
  const {salt, target, signature} = await response.json();
  const encoder = new TextEncoder();
  const expected = Uint8Array.from(target.match(/../g), pair => parseInt(pair, 16));
  for (let start = 0; start < 8192; start += 64) {
    const candidates = Array.from({length:64}, (_, offset) =>
      crypto.subtle.digest('SHA-256', encoder.encode(salt + ':' + (start + offset))));
    const digests = await Promise.all(candidates);
    const match = digests.findIndex(buffer => new Uint8Array(buffer).every((byte,i) => byte === expected[i]));
    if (match >= 0) return {salt, signature, answer:start + match};
  }
  throw new Error('Browser check failed');
};
