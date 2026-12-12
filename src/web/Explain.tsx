import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, DialogTrigger, Input, Label, Popover, TextField } from 'react-aria-components';
import { EXPLAIN_BASE_URL_HINT, EXPLAIN_KEY_ENV, ExplainApi, type ExplainPreview, type ExplainSettings, type ExplainSettingsUpdate } from '../shared/assistant.ts';
import { BUTTON } from './OpenStream.tsx';

const FIELD = 'w-full rounded border border-line bg-app px-2 py-1 font-mono';
const PRIMARY = 'rounded bg-accent px-3 py-1 font-semibold text-white hover:opacity-90 disabled:opacity-40';
/** The provider the user already agreed to send evidence to; until then the disclosure is open. */
const CONSENT_KEY = 'bitdog-explain-consent';
/** Reasoning a provider writes into the answer itself. */
const THINKING = /<think>[\s\S]*?(?:<\/think>|$)/g;
const OFFLINE = 'BitDog’s engine is not answering.';

const host = (url: string) => (URL.canParse(url) ? new URL(url).host : url);
const consented = () => { try { return localStorage.getItem(CONSENT_KEY); } catch { return null; } };
const messageOf = async (response: Response) => ((await response.json().catch(() => null)) as { message?: string } | null)?.message ?? `HTTP ${response.status}`;

/** An LLM explains BitDog's evidence for the session on screen; off until a key is set, and shows what is sent first. */
export function Explain({ sessionId }: { sessionId: string }) {
  const [settings, setSettings] = useState<ExplainSettings>();
  useEffect(() => { void fetch(ExplainApi.settings).then(async (r) => r.ok && setSettings((await r.json()) as ExplainSettings)).catch(() => {}); }, []);
  return (
    <DialogTrigger>
      <Button className={BUTTON}>Explain</Button>
      <Popover placement="bottom end" className="max-h-[80vh] w-[44rem] overflow-auto rounded border border-line bg-app p-3 shadow-xl">
        <Dialog aria-label="Explain" className="space-y-2 outline-none">
          {settings?.keySet ? <Answer key={sessionId} settings={settings} onSettings={setSettings} /> : settings ? <Settings settings={settings} onSaved={setSettings} /> : <p className="text-muted">{OFFLINE}</p>}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

function Answer({ settings, onSettings }: { settings: ExplainSettings; onSettings: (s: ExplainSettings) => void }) {
  const [editing, setEditing] = useState(false);
  const [preview, setPreview] = useState<ExplainPreview>();
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController>(null);
  const agreed = consented() === settings.baseUrl;
  // A send carries the shown payload's id and gets exactly it; a live capture's newer evidence needs a Refresh first.
  const loadPreview = () => void fetch(ExplainApi.preview).then(async (r) => (r.ok ? setPreview((await r.json()) as ExplainPreview) : setError(await messageOf(r)))).catch(() => setError(OFFLINE));
  useEffect(() => {
    loadPreview();
    return () => abort.current?.abort();
  }, [settings]);
  if (editing) return <Settings settings={settings} onSaved={(s) => { setEditing(false); onSettings(s); }} />;

  const send = async () => {
    try { localStorage.setItem(CONSENT_KEY, settings.baseUrl); } catch { /* the disclosure only stays open */ }
    abort.current = new AbortController();
    setBusy(true); setAnswer(''); setError('');
    try {
      const response = await fetch(ExplainApi.answer, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: preview?.id }), signal: abort.current.signal });
      if (!response.ok || !response.body) return setError(await messageOf(response));
      for await (const text of response.body.pipeThrough(new TextDecoderStream())) setAnswer((a) => a + text);
    } catch {
      if (!abort.current.signal.aborted) setError('The answer stopped early.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p className="text-muted">
        Sends BitDog’s own findings on this session, redacted, to <span className="font-mono text-text">{host(settings.baseUrl)}</span> ({settings.model}), which explains them in plain words.
        It adds no verdict: the diagnosis stays BitDog’s.
      </p>
      <div className="flex items-center gap-2">
        <Button isDisabled={busy || !preview} onPress={() => void send()} className={PRIMARY}>{agreed ? 'Explain this session' : `Send to ${host(settings.baseUrl)}`}</Button>
        {busy && <Button onPress={() => abort.current?.abort()} className={BUTTON}>Stop</Button>}
        <Button isDisabled={busy} onPress={loadPreview} className={BUTTON}>Refresh evidence</Button>
        <Button onPress={() => setEditing(true)} className={`${BUTTON} ml-auto`}>Settings</Button>
      </div>
      {error && <p role="alert" className="text-error">{error}</p>}
      {answer && <div className="border-t border-line pt-2 whitespace-pre-wrap select-text">{answer.replace(THINKING, '').trim()}</div>}
      {preview && (
        <details open={!agreed} className="border-t border-line pt-2">
          <summary className="cursor-default text-muted">What is sent{preview.truncated ? ' (cut to size)' : ''}: these two messages and the key, nothing else</summary>
          <p className="mt-1 text-muted">Addresses are redacted as in an evidence bundle: query strings and token-like path parts hashed, IP addresses hidden. No frames, bodies or headers.</p>
          <h3 className="mt-1 font-semibold">System</h3>
          <pre className="max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap select-text">{preview.system}</pre>
          <h3 className="mt-1 font-semibold">Evidence</h3>
          <pre className="max-h-60 overflow-auto font-mono text-[11px] break-all whitespace-pre-wrap select-text">{preview.evidence}</pre>
        </details>
      )}
    </>
  );
}

function Settings({ settings, onSaved }: { settings: ExplainSettings; onSaved: (s: ExplainSettings) => void }) {
  const [form, setForm] = useState({ baseUrl: settings.baseUrl, model: settings.model, key: '' });
  const [error, setError] = useState('');
  const save = async (key: string | null | undefined) => {
    const body: ExplainSettingsUpdate = { baseUrl: form.baseUrl.trim(), model: form.model.trim(), ...(key !== undefined && { key }) };
    const response = await fetch(ExplainApi.settings, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    if (response?.ok) onSaved((await response.json()) as ExplainSettings);
    else setError(response ? await messageOf(response) : OFFLINE);
  };
  return (
    <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void save(form.key.trim() || undefined); }}>
      <p className="text-muted">Explain is off until an API key is set. The key is kept in the macOS Keychain and never shown again.</p>
      <TextField value={form.baseUrl} onChange={(baseUrl) => setForm({ ...form, baseUrl })} className="space-y-0.5">
        <Label>Base URL (OpenAI-compatible)</Label><Input spellCheck="false" className={FIELD} />
      </TextField>
      <p className="text-[11px] text-muted">{EXPLAIN_BASE_URL_HINT}</p>
      <TextField value={form.model} onChange={(model) => setForm({ ...form, model })} className="space-y-0.5">
        <Label>Model</Label><Input spellCheck="false" className={FIELD} />
      </TextField>
      {settings.keyStorable ? (
        <TextField type="password" value={form.key} onChange={(key) => setForm({ ...form, key })} className="space-y-0.5">
          <Label>API key</Label><Input autoComplete="off" placeholder={settings.keySet ? 'Set: leave empty to keep it' : 'Paste the key'} className={FIELD} />
        </TextField>
      ) : <p className="text-warn">The engine runs without the desktop app, so no key can be saved here: set {EXPLAIN_KEY_ENV} before starting it.</p>}
      {error && <p role="alert" className="text-error">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" className={PRIMARY}>Save</Button>
        {settings.keySet && settings.keyStorable && <Button onPress={() => void save(null)} className={BUTTON}>Remove key</Button>}
      </div>
    </form>
  );
}
