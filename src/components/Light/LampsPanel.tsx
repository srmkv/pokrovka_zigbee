import React, { useEffect, useMemo, useRef, useState } from "react";
import { useUiPopup } from "../../contexts/UiPopupContext";

const API_BASE = (process.env.REACT_APP_API_BASE || "/api").replace(/\/$/, "");
const apiUrl = (p: string) => `${API_BASE}${p.startsWith("/") ? p : `/${p}`}`;

const LAMP_ON = "#D89B2B";
const LAMP_OFF = "#7A634A";

// Лампа из конфига на хабе (/api/light-lamps):
// zigbee — реле с writable state, rf — старый RF-код через /api/relay/send-multiple.
export type LightLamp = {
  id: string;
  name: string;
  kind: "zigbee" | "rf";
  friendlyName?: string;
  rfTag?: string;
  rfCode?: number;
};

type ZigbeeDeviceLite = {
  friendlyName: string;
  type?: string;
  label?: string | null;
  effectiveStatus?: string;
  state?: Record<string, unknown>;
  controls?: Array<{ property?: string; writable?: boolean }>;
  definition?: { model?: string; description?: string };
};

function BulbSVG({ isOn, size = 76 }: { isOn: boolean; size?: number }) {
  return (
    <svg
      className="theme-adaptive-icon"
      width={size}
      height={size}
      viewBox="0 0 256 256"
      fill="none"
      style={{
        cursor: "pointer",
        filter: isOn ? "drop-shadow(0 0 24px #d89b2b66)" : undefined,
        transition: "filter 0.2s",
      }}
    >
      <g>
        {/* Лампочка-груша */}
        <path
          d="M117.4,66.8C89.8,72.1,69.3,92.6,64.5,120c-1.2,6.7-1.2,13.3-0.1,18.8c2.5,11.9,10.4,26.1,21.3,38c1.7,1.9,3.9,5.1,4.8,7.1c1.5,3.4,1.7,4.4,2,15.7l0.3,12l1.9,2.8c1.1,1.5,2.9,3.4,4,4.1c1.5,1,2.1,1.9,2.4,3.8c1.2,6.8,7.9,15.4,14.6,18.6c1.9,0.9,5.5,2,7.9,2.4c13.6,2.4,27.3-6.9,30.8-20.8c0.4-1.7,1-3,1.3-3c1.2,0,5.2-4.2,6.5-6.7c1.2-2.3,1.4-4.1,1.8-14.6c0.3-11.3,0.5-12.1,2.1-15.2c1-1.8,3.3-5,5.2-7.1c10.4-11.8,17.5-24.5,20.2-36.2c0.8-3.4,1-6.4,0.7-12.5c-1.2-28.8-21.5-52.9-50.1-59.6C136,66,123.6,65.7,117.4,66.8z M136.4,76.2c20.4,3.2,37.2,17.5,43.9,37.4c2.6,7.8,3.3,18.4,1.6,25.1c-2.3,8.8-9.2,20.9-17.5,30.3c-8.4,9.5-9.4,12.3-9.9,27.5c-0.4,11.2-0.5,11.9-1.9,13.2l-1.5,1.5H128h-23.3l-1.2-1.5c-1.1-1.3-1.2-2.6-1.2-10.6c0-13.5-2.4-21.3-8.6-28.1c-7.7-8.3-14.6-19-17.9-27.9c-1.9-5-2.1-6-2.1-13.5c-0.1-8.5,0.8-12.6,3.7-20.1c5.7-14,18.2-25.9,32.8-30.9C119,75.7,127.7,74.8,136.4,76.2z M144.8,221.6c0,0.2-0.6,1.5-1.3,2.8c-2.6,5.2-9.9,9.7-15.5,9.7c-2.7,0-7.6-1.7-10.4-3.5c-2.4-1.6-6.3-6.8-6.3-8.5c0-0.6,3.4-0.8,16.8-0.8C137.3,221.3,144.8,221.4,144.8,221.6z"
          fill={isOn ? LAMP_ON : LAMP_OFF}
          style={{ transition: "fill 0.2s" }}
        />
        {/* Верхний штрих */}
        <path d="M125.7,13.1c-2.6,1.2-2.8,3.3-2.6,19.8c0.2,15.5,0.2,15.7,1.7,16.9c2.1,1.7,4.7,1.5,6.4-0.3c1.4-1.5,1.4-1.9,1.4-17.8V15.5L131,14C129.3,12.2,127.9,12,125.7,13.1z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        {/* Лучи и декор */}
        <path d="M68.2,28.8c-2.8,2-2.1,4.4,6.4,19c8.2,14.1,9.2,15.2,12.6,14.4c1.9-0.5,3.5-2.6,3.5-4.5c0-1.4-13.9-26.1-16.1-28.6C73.1,27.6,70.3,27.4,68.2,28.8z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M181.1,29.2c-0.7,0.8-4.5,7.2-8.4,14.1c-7.9,13.8-8.5,15.7-5.5,18c2.2,1.7,3.7,1.7,5.7-0.1c2.1-1.8,16.5-27,16.5-28.6C189.3,28.5,183.8,26.3,181.1,29.2z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M26.5,70.7c-1.7,1.7-1.9,2.6-1,5c0.8,2.1,26.8,17.2,29.7,17.2c3.6,0,5.9-4.4,3.7-7.3C57.6,84,31.2,69.1,29.5,69.1C28.7,69.1,27.3,69.8,26.5,70.7z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M211.2,76.8c-7.3,4.2-13.7,8.3-14.3,9.1c-1.5,1.8-1.5,3.2,0.2,5.4c2.3,3,4.2,2.4,18-5.5c6.9-4,13.2-7.8,14.1-8.5c3-2.7,0.8-8.3-3.4-8.2C225.1,69.1,218.5,72.6,211.2,76.8z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M11.3,127.1c-1.9,1.9-1.7,5.4,0.4,7c1.6,1.3,2.5,1.4,17.1,1.4c10.1,0,15.9-0.3,17-0.7c3.3-1.5,3.5-6.6,0.5-8.3c-0.8-0.5-7.3-0.7-17.4-0.7C13.5,125.8,12.6,125.9,11.3,127.1z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M208.8,127.3c-1.7,1.9-1.8,4.3-0.2,6.3c1.2,1.5,1.4,1.5,16.9,1.7c16.8,0.2,18.6-0.1,19.9-2.8c1-2.4,0.9-3.4-0.9-5.1l-1.5-1.6h-16.4C210.3,125.8,210.1,125.8,208.8,127.3z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M40.4,175.4c-7.3,4.2-13.7,8.3-14.4,9.1c-1.5,1.9-1.5,3.3,0.2,5.4c2.3,3,4.2,2.4,18-5.5c6.9-4,13.2-7.8,14.1-8.5c3-2.7,0.7-8.3-3.4-8.2C54.2,167.8,47.6,171.2,40.4,175.4z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        <path d="M197.9,168.7c-0.7,0.5-1.5,1.7-1.7,2.5c-0.8,3.4,0.3,4.4,14.4,12.6c14.6,8.4,17,9.2,19,6.4c1.2-1.7,1.4-4.4,0.3-5.9c-1.2-1.5-27.7-16.6-29.2-16.6C199.9,167.7,198.7,168.2,197.9,168.7z" fill={isOn ? LAMP_ON : LAMP_OFF} style={{ transition: "fill 0.2s" }} />
        {/* Эффект свечения при включении */}
        {isOn && (
          <>
            <circle cx={128} cy={130} r={80} fill="#d89b2b26" style={{ transition: "opacity 0.2s" }} />
            <circle cx={128} cy={130} r={102} fill="#d89b2b12" style={{ transition: "opacity 0.2s" }} />
          </>
        )}
      </g>
    </svg>
  );
}

async function readError(response: Response) {
  try {
    const data = await response.json();
    return data?.error || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

function isControllableRelay(device: ZigbeeDeviceLite): boolean {
  if (!device || device.friendlyName === "Coordinator" || String(device.type || "").toLowerCase() === "coordinator") return false;
  if ((device.controls || []).some((c) => String(c.property || "").toLowerCase() === "state" && c.writable)) return true;
  return Object.prototype.hasOwnProperty.call(device.state || {}, "state");
}

function zigbeeDeviceOptionLabel(device: ZigbeeDeviceLite): string {
  const label = String(device.label || "").trim();
  const model = device.definition?.model || "";
  const short = device.friendlyName.length > 8 ? `…${device.friendlyName.slice(-4)}` : device.friendlyName;
  if (label) return `${label} (${short})`;
  return `${model || "Реле"} ${short}`;
}

// Одна лампочка в сетке
function LampTile({
  lamp,
  isOn,
  known,
  busy,
  onToggle,
}: {
  lamp: LightLamp;
  isOn: boolean;
  known: boolean;
  busy: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex min-w-0 select-none flex-col items-center">
      <button
        onClick={onToggle}
        disabled={busy}
        aria-pressed={known ? isOn : undefined}
        aria-label={"Свет · "+lamp.name}
        title={lamp.name}
        className="border-0 bg-transparent p-0 leading-none"
        style={{ cursor: busy ? "not-allowed" : "pointer" }}
      >
        <BulbSVG isOn={isOn} />
      </button>
      <span className="max-w-full truncate text-sm" style={{ color: isOn ? LAMP_ON : undefined }} title={lamp.name}>
        <span className={isOn ? "" : "text-ink-muted"}>{lamp.name}</span>
      </span>
      <div
        className={`mt-1 text-xs font-semibold tracking-wide ${isOn ? "" : "text-ink-muted"}`}
        style={{ color: isOn ? LAMP_ON : undefined, textShadow: isOn ? "0 2px 14px #ffe06655" : undefined }}
      >
        {busy ? "..." : !known ? "НЕТ ДАННЫХ" : isOn ? "ВКЛЮЧЕНО" : "ВЫКЛЮЧЕНО"}
      </div>
    </div>
  );
}

const LampsPanel: React.FC<{room?:string}> = ({room="Все"}) => {
  const { showAlert, confirm } = useUiPopup();
  const [lamps, setLamps] = useState<LightLamp[] | null>(null);
  const [zigbeeDevices, setZigbeeDevices] = useState<ZigbeeDeviceLite[]>([]);
  const [rfRelays, setRfRelays] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  // Настройка
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<LightLamp[]>([]);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState("");
  const [newDevice, setNewDevice] = useState("");

  // Оптимистичное состояние после клика: lampId → { value, until }
  const pendingRef = useRef<Record<string, { value: boolean; until: number }>>({});
  const [, forceTick] = useState(0);

  async function loadLamps() {
    try {
      const r = await fetch(apiUrl("/light-lamps"), { cache: "no-store" });
      if (!r.ok) return;
      const j = await r.json();
      if (Array.isArray(j.lamps)) setLamps(j.lamps);
    } catch { /* ignore */ }
  }

  async function loadStates() {
    try {
      const [homeR, zbR] = await Promise.all([
        fetch(apiUrl("/home"), { cache: "no-store" }),
        fetch(apiUrl("/zigbee/status"), { cache: "no-store" }),
      ]);
      if (!homeR.ok || !zbR.ok) throw Error();
      if (homeR.ok) {
        const home = await homeR.json();
        if (home?.relays && typeof home.relays === "object") setRfRelays(home.relays);
      }
      if (zbR.ok) {
        const zb = await zbR.json();
        if (Array.isArray(zb.devices)) setZigbeeDevices(zb.devices);
      }
    } catch { setZigbeeDevices([]); setRfRelays({}); }
  }

  useEffect(() => {
    loadLamps();
    loadStates();
    const t = window.setInterval(loadStates, 4000);
    return () => window.clearInterval(t);
  }, []);

  const zigbeeByName = useMemo(() => {
    const map = new Map<string, ZigbeeDeviceLite>();
    zigbeeDevices.forEach((d) => map.set(d.friendlyName, d));
    return map;
  }, [zigbeeDevices]);

  const relayOptions = useMemo(() => zigbeeDevices.filter(isControllableRelay), [zigbeeDevices]);

  // Текущее состояние лампы: оптимистичный клик (5 с) > данные сервера
  function lampState(lamp: LightLamp): { isOn: boolean; known: boolean } {
    const pending = pendingRef.current[lamp.id];
    if (pending && pending.until > Date.now()) return { isOn: pending.value, known: true };
    if (lamp.kind === "zigbee" && lamp.friendlyName) {
      const device=zigbeeByName.get(lamp.friendlyName);
      if (device?.effectiveStatus !== "online" || device.state?._stale) return {isOn:false,known:false};
      const value = device.state?.state;
      if (value == null) return { isOn: false, known: false };
      return { isOn: ["on", "true", "1"].includes(String(value).toLowerCase()), known: true };
    }
    if (lamp.kind === "rf" && lamp.rfTag) {
      const value = rfRelays[lamp.rfTag];
      if (typeof value !== "boolean") return { isOn: false, known: false };
      return { isOn: value, known: true };
    }
    return { isOn: false, known: false };
  }

  async function toggleLamp(lamp: LightLamp) {
    if (busyId) return;
    const next = !lampState(lamp).isOn;
    setBusyId(lamp.id);
    if (lamp.kind==="rf") pendingRef.current[lamp.id] = { value: next, until: Date.now() + 5000 };
    forceTick((v) => v + 1);
    try {
      if (lamp.kind === "zigbee" && lamp.friendlyName) {
        const r = await fetch(apiUrl(`/zigbee/devices/${encodeURIComponent(lamp.friendlyName)}/set`), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: next ? "ON" : "OFF" }),
        });
        if (!r.ok) throw new Error(await readError(r));
      } else if (lamp.kind === "rf" && lamp.rfTag && lamp.rfCode != null) {
        const r = await fetch(apiUrl("/relay/send-multiple"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ codes: [{ tag: lamp.rfTag, code: lamp.rfCode, state: next }] }),
        });
        const result = await r.json().catch(() => ({}));
        if (!(r.ok && result?.sent?.[0]?.success)) throw new Error(result?.error || "Ошибка отправки RF-кода");
      } else {
        throw new Error("У лампы нет привязки");
      }
      loadStates();
    } catch (e: unknown) {
      delete pendingRef.current[lamp.id];
      forceTick((v) => v + 1);
      showAlert({ tone: "error", title: lamp.name, message: e instanceof Error ? e.message : "Команда не выполнена" });
    } finally {
      setBusyId(null);
    }
  }

  // ===== Настройка =====

  function startEditing() {
    setDraft((lamps || []).map((l) => ({ ...l })));
    setNewName("");
    setNewDevice(relayOptions[0]?.friendlyName || "");
    setEditing(true);
  }

  function updateDraft(id: string, patch: Partial<LightLamp>) {
    setDraft((items) => items.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }

  function moveDraft(id: string, dir: -1 | 1) {
    setDraft((items) => {
      const i = items.findIndex((l) => l.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= items.length) return items;
      const next = [...items];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }

  async function removeDraft(lamp: LightLamp) {
    const ok = await confirm({ tone: "warning", title: "Удалить лампу", message: `Убрать «${lamp.name}» из блока освещения? Само устройство не пострадает.`, confirmLabel: "Удалить" });
    if (ok) setDraft((items) => items.filter((l) => l.id !== lamp.id));
  }

  function addDraft() {
    const name = newName.trim();
    if (!name || !newDevice) {
      showAlert({ tone: "error", title: "Новая лампа", message: "Укажите название и выберите Zigbee-реле." });
      return;
    }
    const id = `lamp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    setDraft((items) => [...items, { id, name, kind: "zigbee", friendlyName: newDevice }]);
    setNewName("");
  }

  async function saveDraft() {
    if (draft.some((l) => !l.name.trim())) {
      showAlert({ tone: "error", title: "Освещение", message: "У каждой лампы должно быть название." });
      return;
    }
    setSaving(true);
    try {
      const r = await fetch(apiUrl("/light-lamps"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lamps: draft.map((l) => ({ ...l, name: l.name.trim() })) }),
      });
      if (!r.ok) throw new Error(await readError(r));
      const j = await r.json();
      setLamps(Array.isArray(j.lamps) ? j.lamps : draft);
      setEditing(false);
      showAlert({ tone: "info", title: "Освещение", message: "Настройки ламп сохранены." });
    } catch (e: unknown) {
      showAlert({ tone: "error", title: "Освещение", message: e instanceof Error ? e.message : "Не удалось сохранить" });
    } finally {
      setSaving(false);
    }
  }

  const visible = lamps?.filter(lamp => room==="Все" || lamp.name.trim().toLowerCase()===room.toLowerCase());
  const inputCls = "rounded-lg border border-line bg-inset px-3 py-2 text-sm text-ink outline-none focus:border-blue-500";

  return (
    <div className="rounded-2xl border border-line bg-card p-4">
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className="text-sm font-semibold uppercase tracking-wide text-ink-soft">Освещение</div>
        {!editing && room==="Все" && (
          <button onClick={startEditing} title="Добавить, переименовать или удалить лампы" className="rounded-lg border border-line px-3 py-1.5 text-xs text-ink-soft hover:bg-panel">
            ⚙ Настроить
          </button>
        )}
      </div>

      {editing ? (
        <div className="space-y-2">
          {draft.length === 0 && <div className="rounded-xl border border-line bg-panel p-3 text-sm text-ink-muted">Ламп нет — добавьте первую ниже.</div>}
          {draft.map((lamp, index) => (
            <div key={lamp.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-panel p-2.5">
              <input value={lamp.name} maxLength={64} onChange={(e) => updateDraft(lamp.id, { name: e.target.value })} placeholder="Название (например «Комната»)" className={`${inputCls} w-40 flex-1 min-w-[8rem]`} />
              {lamp.kind === "zigbee" ? (
                <select value={lamp.friendlyName || ""} onChange={(e) => updateDraft(lamp.id, { friendlyName: e.target.value })} className={`${inputCls} min-w-[10rem] flex-1`}>
                  {lamp.friendlyName && !relayOptions.some((d) => d.friendlyName === lamp.friendlyName) && (
                    <option value={lamp.friendlyName}>{lamp.friendlyName} (нет в сети)</option>
                  )}
                  {relayOptions.map((d) => (
                    <option key={d.friendlyName} value={d.friendlyName}>{zigbeeDeviceOptionLabel(d)}</option>
                  ))}
                </select>
              ) : (
                <span className="rounded-lg bg-inset px-3 py-2 text-xs text-ink-muted" title={`код ${lamp.rfCode}`}>RF · {lamp.rfTag}</span>
              )}
              <div className="flex shrink-0 gap-1">
                <button disabled={index === 0} onClick={() => moveDraft(lamp.id, -1)} title="Выше" className="rounded-lg border border-line px-2 py-1.5 text-xs text-ink-soft hover:bg-inset disabled:opacity-40">↑</button>
                <button disabled={index === draft.length - 1} onClick={() => moveDraft(lamp.id, 1)} title="Ниже" className="rounded-lg border border-line px-2 py-1.5 text-xs text-ink-soft hover:bg-inset disabled:opacity-40">↓</button>
                <button onClick={() => removeDraft(lamp)} className="rounded-lg border border-red-500/40 px-2.5 py-1.5 text-xs text-red-300 hover:bg-red-500/10">Удалить</button>
              </div>
            </div>
          ))}

          <div className="flex flex-wrap items-end gap-2 rounded-xl border border-dashed border-line bg-panel p-2.5">
            <label className="flex flex-1 min-w-[8rem] flex-col gap-1 text-xs text-ink-muted">Новая лампа
              <input value={newName} maxLength={64} onChange={(e) => setNewName(e.target.value)} placeholder="Название" className={inputCls} />
            </label>
            <label className="flex flex-1 min-w-[10rem] flex-col gap-1 text-xs text-ink-muted">Zigbee-реле
              <select value={newDevice} onChange={(e) => setNewDevice(e.target.value)} className={inputCls}>
                {relayOptions.length === 0 && <option value="">нет доступных реле</option>}
                {relayOptions.map((d) => (
                  <option key={d.friendlyName} value={d.friendlyName}>{zigbeeDeviceOptionLabel(d)}</option>
                ))}
              </select>
            </label>
            <button onClick={addDraft} disabled={!newName.trim() || !newDevice} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-60">Добавить</button>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setEditing(false)} disabled={saving} className="rounded-lg border border-line px-4 py-2 text-sm text-ink-soft hover:bg-panel disabled:opacity-60">Отмена</button>
            <button onClick={saveDraft} disabled={saving} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-60">{saving ? "Сохранение..." : "Сохранить"}</button>
          </div>
        </div>
      ) : lamps === null ? (
        <div className="p-2 text-sm text-ink-muted">Загрузка ламп...</div>
      ) : !visible?.length ? (
        <div className="rounded-xl border border-line bg-panel p-3 text-sm text-ink-muted">Нет ламп с таким названием. Все лампы доступны в разделе «Свет».</div>
      ) : (
        <div className="grid grid-cols-2 items-start gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
          {visible.some(l=>l.kind==="rf") && <p className="dash-note col-span-full">Для радиоламп показана последняя настройка без обратной связи.</p>}
          {visible.map((lamp) => {
            const { isOn, known } = lampState(lamp);
            return <LampTile key={lamp.id} lamp={lamp} isOn={isOn} known={known} busy={busyId === lamp.id} onToggle={() => toggleLamp(lamp)} />;
          })}
        </div>
      )}
    </div>
  );
};

export default LampsPanel;
