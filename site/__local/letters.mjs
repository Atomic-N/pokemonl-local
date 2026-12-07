// Forward to the native phone log, then acknowledge only a saved copy.
export function installLetterDelivery(game) {
  const { online, phone } = game ?? {};
  if (!online || !phone || typeof online.host?.letters !== "function" || online.__localLetters) return;
  online.__localLetters = true;
  let busy = false, again = false, retry = 0, attempts = 0;
  const present = (row) => phone.log?.some((entry) => entry.k === "chat" && !entry.me && entry.who === "@" + row.user &&
    entry.irl === row.at && entry.text === row.text);
  const defer = () => {
    clearTimeout(retry);
    if (++attempts <= 12) retry = setTimeout(pull, 5000);
  };
  async function pull() {
    if (busy) return;
    const char = online.char?.id, token = online.session?.token;
    if (!char || !token) return;
    if (!online.inChannel() || !online.host.ready?.()) { defer(); return; }
    const same = () => char === online.char?.id && token === online.session?.token;
    clearTimeout(retry);
    busy = true;
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    try {
      const response = await fetch("/api/letters?delivery=1&char=" + encodeURIComponent(char), { headers, cache: "no-store" });
      if (!response.ok) { if (response.status >= 500 && same()) defer(); return; }
      const payload = await response.json();
      if (!same()) return;
      const rows = Array.isArray(payload.letters) ? payload.letters : [];
      if (!rows.length) { attempts = 0; return; }
      const missing = rows.filter((row) => !present(row));
      if (missing.length) online.host.letters(missing);
      const ids = rows.filter(present).map((row) => row.id);
      if (!ids.length) return; // Native phone filtering (e.g. block list) does not mark as delivered.
      if ((await online.commit(0)) === null || !same()) { if (same()) defer(); return; }
      const result = await fetch("/api/letters/ack", { method: "POST", headers, body: JSON.stringify({ char, ids }) });
      if (!same()) return;
      if (!result.ok) { defer(); return; }
      const acked = (await result.json()).acked;
      if (acked?.length !== ids.length) { defer(); return; }
      attempts = 0;
      // Pull the next batch, if any, after the current delivery finishes.
      if (rows.length === 30 && ids.length === rows.length) retry = setTimeout(pull, 300);
    } catch { if (same()) defer(); }
    finally {
      busy = false;
      if (again) {
        again = false;
        clearTimeout(retry);
        retry = setTimeout(pull, 50);
      }
    }
  }
  online.fetchLetters = () => { attempts = 0; if (busy) { again = true; return; } return pull(); };
  void online.fetchLetters();
}
