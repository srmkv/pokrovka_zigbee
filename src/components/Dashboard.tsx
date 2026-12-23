import React, { useEffect, useState } from "react";

export const routes = {
  home: "Дом",
  rooms: "Комнаты",
  automation: "Сценарии",
  more: "Ещё",
  water: "Вода",
  sensors: "Датчики",
  weather: "Погода",
  traffic: "Пробки",
  system: "Система",
  settings: "Настройки",
  light: "Свет",
  heat: "Тёплый пол",
  blinds: "Жалюзи",
  ir: "Пульты",
};
export type Page = keyof typeof routes;
export type Go = (page: Page) => void;
const paths: Record<Page, string> = {
  home: "M3 10 12 3l9 7v11h-7v-7h-4v7H3z",
  rooms: "M3 3h7v8H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 15h7v6H3z",
  automation: "M13 2 4 14h7l-1 8 10-13h-8z",
  more: "M4 6h16M4 12h16M4 18h16",
  water: "M12 2C10 6 5 10 5 14a7 7 0 0 0 14 0c0-4-5-8-7-12ZM9 14a3 3 0 0 0 3 3",
  light: "M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9ZM10 21h4",
  heat: "M6 4c-6 6 6 10 0 16M12 4c-6 6 6 10 0 16M18 4c-6 6 6 10 0 16",
  blinds: "M3 4h18M4 9h16M4 14h16M4 19h16M17 4v17",
  ir: "M8 3h8v18H8zM11 7h2M11 12h2M11 16h2",
  sensors: "M8 8a6 6 0 0 0 0 8M16 8a6 6 0 0 1 0 8M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14M11 12h2",
  system: "M5 5h14v14H5zM9 9h6v6H9zM2 9h3M2 15h3M19 9h3M19 15h3M9 2v3M15 2v3M9 19v3M15 19v3",
  settings: "M3 6h5m4 0h9M3 12h11m4 0h3M3 18h5m4 0h9M8 4h4v4H8zM14 10h4v4h-4zM8 16h4v4H8z",
  weather: "M7 19a5 5 0 1 1 0-10 6 6 0 0 1 12 1 4.5 4.5 0 0 1-1 9z",
  traffic: "M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2zM9 3v16m6-14v16",
};
export function Icon({ id }: { id: Page }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[id]} />
    </svg>
  );
}

export type Run = {
  name: string;
  at: string;
  result: string;
  ok: boolean;
  steps: { name: string; status: string; detail: string }[];
};
export type Summary = {
  sensorsTotal: number;
  sensorsUnknown: number;
  sensorsOk: number;
  activeLeaks: number;
  activeLeakSensors: { name: string }[];
  activeScenarioName?: string;
  lastRun?: Run;
  eventsCount: number;
  safety: {
    connected: boolean;
    online: number;
    count: number;
    smoke: { name: string; online: boolean }[];
    valves: { id: string; label: string; online: boolean; position: "open" | "closed" | null; at: string | null }[];
    alarms: { key: string; text: string; online: boolean }[];
  };
};
const base = (process.env.REACT_APP_API_BASE || "/api").replace(/\/$/, "");
export function useSummary() {
  const [data, setData] = useState<Summary | null>(null);
  const [lost, setLost] = useState(false);
  useEffect(() => {
    let stop = false,
      seq = 0;
    async function read() {
      const id = ++seq;
      const ctl = new AbortController();
      const t = window.setTimeout(() => ctl.abort(), 4000);
      try {
        const r = await fetch(base + "/system/summary", { cache: "no-store", signal: ctl.signal });
        if (!r.ok) throw Error();
        const d: Summary = await r.json();
        if (!d.safety || !Array.isArray(d.safety.valves)) throw Error();
        if (!stop && id === seq) {
          setData(d);
          setLost(false);
        }
      } catch {
        if (!stop && id === seq) setLost(true);
      } finally {
        window.clearTimeout(t);
      }
    }
    read();
    const timer = window.setInterval(read, 5000);
    window.addEventListener("sensors-registry-refresh", read);
    window.addEventListener("focus", read);
    return () => {
      stop = true;
      window.clearInterval(timer);
      window.removeEventListener("sensors-registry-refresh", read);
      window.removeEventListener("focus", read);
    };
  }, []);
  return { summary: lost ? null : data, lost, last: data };
}
export function leakLabel(s: Summary | null) {
  if (!s || !s.sensorsTotal) return "Нет данных";
  if (s.activeLeaks) return "Протечка · " + s.activeLeakSensors.map((x) => x.name).join(", ");
  if (s.sensorsOk !== s.sensorsTotal) return `Нет данных · ${s.sensorsUnknown} из ${s.sensorsTotal}`;
  return "Все датчики сухие";
}

export function AlarmStrip({ last, lost, go }: { last: Summary | null; lost: boolean; go: Go }) {
  const leak = last?.activeLeaks;
  const alarms = last?.safety.alarms || [];
  if (!lost && !leak && !alarms.length) return null;
  return (
    <div role="alert" className="alert-ribbon">
      {!!leak && <button onClick={() => go("water")}>{leakLabel(last)} →</button>}
      {alarms.map((a, i) => (
        <button key={i} onClick={() => go("sensors")}>
          {a.text}
          {!a.online ? " · последнее показание" : ""} →
        </button>
      ))}
      {lost && <span>Сервер недоступен · данные не обновляются</span>}
    </div>
  );
}

export function LastRun({ s }: { s: Summary | null }) {
  const run = s?.lastRun;
  if (!run)
    return (
      <div className="dash-card">
        <p>
          {s?.activeScenarioName ? s.activeScenarioName + " · нет отчёта о выполнении" : "Нет отчёта о запуске"}
        </p>
      </div>
    );
  return (
    <details className="dash-card">
      <summary>
        <b>{run.name}</b> ·{" "}
        {new Date(run.at).toLocaleString("ru-RU", {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })}
        <span className={run.ok ? "" : "caution"}> · {run.result}</span>
      </summary>
      {run.steps.map((x, i) => (
        <div className="step" key={i}>
          <b>{x.name}</b>
          <span className={x.status === "failed" ? "caution" : ""}>{x.detail}</span>
        </div>
      ))}
    </details>
  );
}
export function MenuTiles({ ids, go }: { ids: Page[]; go: Go }) {
  return (
    <div className="dash-tiles">
      {ids.map((id) => (
        <button key={id} onClick={() => go(id)}>
          <Icon id={id} />
          <b>{routes[id]}</b>
          <span aria-hidden>›</span>
        </button>
      ))}
    </div>
  );
}

const choices: Page[] = [
  "light",
  "automation",
  "blinds",
  "heat",
  "water",
  "sensors",
  "ir",
  "weather",
  "traffic",
  "system",
];
export function Dashboard({ s, go }: { s: Summary | null; go: Go }) {
  const safe = s?.safety;
  const [edit, setEdit] = useState(false);
  const [favorites, setFavorites] = useState<Page[]>(() => {
    const saved = localStorage.getItem("home-links");
    return saved !== null
      ? choices.filter((k) => saved.split(",").includes(k))
      : ["light", "automation", "blinds", "heat"];
  });
  const smoke = safe?.smoke || [];
  const total = safe?.count || 0;
  const smokeOk = smoke.length > 0 && smoke.every((x) => x.online);
  return (
    <div className="home-grid">
      <div className="dash-stack">
        <h2>Состояние дома</h2>
        <div className="dash-card water-card">
          <div className="card-title">
            <Icon id="water" />
            Водоснабжение
          </div>
          {!safe?.valves.length && <p>{safe ? "Нет привязанных кранов" : "Нет данных о кранах"}</p>}
          {safe?.valves.map((v) => (
            <div key={v.id} className="valve-read">
              <span>
                {v.id.startsWith("bath") ? "Ванная" : "Гардеробная"} · {v.label}
              </span>
              <strong className={v.position ? "" : "caution"}>
                {!v.online
                  ? "Кран вне сети"
                  : v.position === "open"
                    ? "Кран сообщает об открытии"
                    : v.position === "closed"
                      ? "Кран сообщает о закрытии"
                      : "Нет свежего показания"}
              </strong>
              {!v.position ? (
                <p>Положение не подтверждено</p>
              ) : (
                v.at && <p>Ответ в {new Date(v.at).toLocaleTimeString("ru-RU")}</p>
              )}
            </div>
          ))}
          <button className="dash-action" onClick={() => go("water")}>
            Перейти к воде <span>→</span>
          </button>
        </div>
        <div className="dash-card status-lines">
          <button onClick={() => go("water")}>
            <span>Протечки</span>
            <strong className={s?.sensorsTotal && s.sensorsOk === s.sensorsTotal ? "" : "caution"}>
              {leakLabel(s)}
            </strong>
          </button>
          <button onClick={() => go("sensors")}>
            <span>Датчик дыма</span>
            <strong className={smokeOk ? "" : "caution"}>
              {!smoke.length ? "Нет данных" : smokeOk ? "На связи" : "Нет связи"}
            </strong>
          </button>
          <button onClick={() => go("sensors")}>
            <span>Сеть Zigbee</span>
            <strong className={!safe?.connected || total !== safe.online ? "caution" : ""}>
              {safe?.connected ? `${safe.online} из ${total} в сети` : "Нет связи"}
            </strong>
          </button>
        </div>
      </div>
      <div className="dash-stack">
        <div className="card-title">
          <h2>Избранное</h2>
          <button className="link-action" onClick={() => setEdit(!edit)}>
            {edit ? "Готово" : "Изменить"}
          </button>
        </div>
        {edit ? (
          <div className="dash-card">
            {choices.map((id) => (
              <label key={id} className="flex items-center gap-3 py-2">
                <input
                  type="checkbox"
                  checked={favorites.includes(id)}
                  onChange={() => {
                    const next = favorites.includes(id) ? favorites.filter((k) => k !== id) : [...favorites, id];
                    localStorage.setItem("home-links", next.join(","));
                    setFavorites(next);
                  }}
                />
                {routes[id]}
              </label>
            ))}
          </div>
        ) : (
          <MenuTiles go={go} ids={favorites} />
        )}
        <h2>Последний сценарий</h2>
        <LastRun s={s} />
      </div>
    </div>
  );
}
