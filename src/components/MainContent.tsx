import React, { useState } from "react";
import LightSlider from "./Light/LightSlider";
import BlindsControlRoom from "./Blinds/BlindsControlRoom";
import BlindsControlKitchen from "./Blinds/BlindsControlKitchen";
import BlindsControlHoll from "./Blinds/BlindsControlHoll";
import LightEffects from "./Light/LightEffects";
import FloorHeatingWidget from "./Floor/FloorHeatingWidget";
import FloorHeatingWidgetBath from "./Floor/FloorHeatingWidgetBath";
import TrafficWidget from "./TrafficWidget";
import WaterValves from "./Water/WaterValves";
import WeatherTab from "./Weather/WeatherTab";

import LampsPanel from "./Light/LampsPanel";
import AutomationOverview from "./Automation/AutomationOverview";
import ScenarioPanel from "./Automation/ScenarioPanel";
import RulesPanel from "./Automation/RulesPanel";
import DeviceHeartbeatPanel from "./Automation/DeviceHeartbeatPanel";
import EventLogPanel from "./Automation/EventLogPanel";
import SensorAdminPanel from "./Automation/SensorAdminPanel";
import SensorsGrid from "./Water/SensorsGrid";

import NotificationBell from "./NotificationBell";
import SystemPanel from "./System/SystemPanel";
import TelegramSettingsPanel from "./Settings/TelegramSettingsPanel";
import VpnSettingsPanel from "./Settings/VpnSettingsPanel";
import ZigbeePanel, { DeviceLinksPanel } from "./Zigbee/ZigbeePanel";
import IrRemotesPanel from "./IR/IrRemotesPanel";
import IrControls from "./IR/IrControls";
import { ThemeId, THEME_IDS, themes } from "../types/theme";

import { Dashboard, AlarmStrip, LastRun, MenuTiles, useSummary, routes, Page, Icon } from "./Dashboard";
import "./dashboard.css";

const main: Page[] = ["home", "rooms", "automation", "more"];
const other: Page[] = ["sensors", "water", "weather", "traffic", "system", "settings"];
const tabs: Page[] = ["light", "heat", "blinds", "ir"];
const rooms = ["Все", "Прихожая", "Зал", "Кухня", "Ванная", "Гардероб", "Комната"];
function getStartPage(): Page {
  const saved = localStorage.getItem("home-start");
  return saved && Object.prototype.hasOwnProperty.call(routes, saved) ? (saved as Page) : "weather";
}

interface MainContentProps {
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
  onOpenNav?: () => void;
}

const MainContent: React.FC<MainContentProps> = ({ theme, setTheme, onOpenNav }) => {
  const [tab, setTab] = useState<Page>(getStartPage);
  const [room, setRoom] = useState("Все");
  const [section, setSection] = useState("zigbee");
  const [add, setAdd] = useState(false);
  const { summary, lost, last } = useSummary();
  const go = (page: Page) => {
    setTab(page);
    setRoom("Все");
    setSection("zigbee");
    setAdd(false);
    document.querySelectorAll(".screen-scroll").forEach((el) => (el.scrollTop = 0));
  };
  const nav = (
    <nav aria-label="Основное меню" className="dash-nav">
      {main.map((id) => (
        <button
          key={id}
          onClick={() => go(id)}
          aria-current={
            tab === id || (id === "more" && other.includes(tab)) || (id === "rooms" && tabs.includes(tab))
              ? "page"
              : undefined
          }
        >
          <Icon id={id} />
          {routes[id]}
        </button>
      ))}
    </nav>
  );
  const all = room === "Все";
  const controls = (id: Page) => tab === id || tab === "rooms";
  return (
    <div className="app-content dash-layout">
      <header className="dash-header">
        <button className="brand-link" aria-label="Дом" onClick={() => go("home")}>
          <Icon id="home" />
          <span>Покровка</span>
        </button>
        <h1>{routes[tab]}</h1>
        <button className="water-link" onClick={() => go("water")}>
          <Icon id="water" />
          Вода
        </button>
        <NotificationBell />
      </header>
      <AlarmStrip last={last} lost={lost} go={go} />
      <div key={tab} className="dash-view">
        {tab === "home" ? (
          <div className="screen-scroll">
            <Dashboard s={summary} go={go} />
          </div>
        ) : tab === "more" ? (
          <div className="screen-scroll dash-stack">
            <h2>Разделы</h2>
            <MenuTiles go={go} ids={other} />
          </div>
        ) : tab === "water" ? (
          <div className="screen-scroll dash-stack">
            <WaterValves />
            <h2>Датчики протечки</h2>
            <SensorsGrid />
          </div>
        ) : tab === "weather" ? (
          <div className="h-full min-h-0 flex flex-col">
            <button onClick={onOpenNav} className="link-action self-start xl:hidden">
              Погода сейчас →
            </button>
            <div className="min-h-0 flex-1">
              <WeatherTab />
            </div>
          </div>
        ) : tab === "rooms" || tabs.includes(tab) ? (
          <div className="screen-scroll dash-stack">
            {tab === "rooms" && (
              <>
                <div className="segments rooms-list">
                  {rooms.map((r) => (
                    <button key={r} aria-pressed={r === room} onClick={() => setRoom(r)}>
                      {r}
                    </button>
                  ))}
                </div>
                {all && <MenuTiles go={go} ids={tabs} />}
              </>
            )}
            {controls("light") && <LampsPanel room={room} />}
            {controls("light") && all && (
              <>
                <h2>Подсветка</h2>
                <div className="grid gap-3 xl:grid-cols-2">
                  <LightSlider />
                  <LightEffects />
                </div>
              </>
            )}
            {controls("heat") && (all || ["Прихожая", "Ванная"].includes(room)) && (
              <>
                <h2>Тёплый пол</h2>
                <p className="dash-note">Показаны настройки без подтверждения нагрева.</p>
                <div className="grid gap-3 md:grid-cols-2">
                  {(all || room === "Прихожая") && <FloorHeatingWidget />}
                  {(all || room === "Ванная") && <FloorHeatingWidgetBath />}
                </div>
              </>
            )}
            {controls("ir") && all && <IrControls />}
            {controls("blinds") && (all || ["Зал", "Комната", "Кухня"].includes(room)) && (
              <>
                <h2>Жалюзи</h2>
                <p className="dash-note">Показано заданное положение без обратной связи.</p>
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {(all || room === "Кухня") && <BlindsControlKitchen />}
                  {(all || room === "Зал") && <BlindsControlHoll />}
                  {(all || room === "Комната") && <BlindsControlRoom />}
                </div>
              </>
            )}
            {tab === "rooms" && (all || room === "Ванная" || room === "Гардероб") && (
              <button className="dash-action" onClick={() => go("water")}>
                Водоснабжение →
              </button>
            )}
          </div>
        ) : tab === "automation" ? (
          <div className="screen-scroll dash-stack">
            <LastRun s={summary} />
            <ScenarioPanel />
            <AutomationOverview summary={summary} />
            <div className="h-[400px]">
              <RulesPanel />
            </div>
            <DeviceLinksPanel />
            <div className="h-[440px]">
              <EventLogPanel />
            </div>
          </div>
        ) : tab === "sensors" ? (
          <div className="flex flex-col h-full min-h-0 gap-3">
            <div className="segments">
              {Object.entries({ zigbee: "Zigbee", arduino: "Arduino", ir: "ИК-пульты" }).map(([id, label]) => (
                <button key={id} aria-pressed={section === id} onClick={() => setSection(id)}>
                  {label}
                </button>
              ))}
            </div>
            <div className="flex-1 min-h-0">
              {section === "zigbee" ? (
                <ZigbeePanel />
              ) : section === "ir" ? (
                <div className="screen-scroll">
                  <IrRemotesPanel />
                </div>
              ) : (
                <div className="flex flex-col h-full min-h-0 gap-3">
                  <button className="link-action self-start" onClick={() => setAdd(!add)}>
                    {add ? "← К списку" : "Добавить датчик"}
                  </button>
                  <div className="screen-scroll">{add ? <SensorAdminPanel /> : <SensorsGrid />}</div>
                </div>
              )}
            </div>
          </div>
        ) : tab === "system" ? (
          <div className="h-full min-h-0 overflow-y-auto custom-scroll flex flex-col gap-3 pr-1">
            <div className="h-[78vh] shrink-0">
              <SystemPanel />
            </div>
            <div className="h-[62vh] shrink-0">
              <DeviceHeartbeatPanel />
            </div>
          </div>
        ) : tab === "settings" ? (
          <div className="h-full min-h-0 overflow-auto py-4">
            <div className="mx-auto w-full max-w-5xl space-y-4">
              <div className="rounded-2xl border border-[#2a2b46] bg-darkblue p-6 shadow-sm">
                <h3 className="text-2xl font-bold text-gray-150">Настройки интерфейса</h3>
                <p className="text-sm text-gray-400 mt-2">Выберите оформление и стартовую страницу.</p>
                <label className="block my-3">
                  Стартовая страница
                  <select
                    className="ml-2 p-2 rounded-lg bg-inset"
                    defaultValue={getStartPage()}
                    onChange={(e) => localStorage.setItem("home-start", e.target.value)}
                  >
                    {(Object.keys(routes) as Page[]).map((k) => (
                      <option key={k} value={k}>
                        {routes[k]}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="theme-picker" role="group" aria-label="Оформление">
                  {THEME_IDS.map((id) => {
                    const { title, hint, base, card, accent } = themes[id];
                    return (
                      <button
                        key={id}
                        type="button"
                        className="theme-choice"
                        aria-pressed={theme === id}
                        onClick={() => setTheme(id)}
                      >
                        <span className="theme-sample" data-preview={id} style={{ backgroundColor: base }} aria-hidden="true">
                          <svg viewBox="0 0 160 84" fill={card}>
                            <rect x="10" y="10" width="38" height="64" rx="6" />
                            <circle cx="29" cy="28" r="9" fill={accent} />
                            <path d="M20 50h18m-14 8h10" stroke={accent} strokeWidth="3" strokeLinecap="round" />
                            <rect x="54" y="10" width="96" height="14" rx="5" />
                            <rect x="57" y="13" width="30" height="8" rx="3" fill={accent} />
                            <rect x="54" y="30" width="45" height="44" rx="6" />
                            <rect x="105" y="30" width="45" height="44" rx="6" />
                            <path d="M63 41h18m32 0h19" stroke={accent} strokeWidth="3" strokeLinecap="round" />
                          </svg>
                        </span>
                        <span className="theme-title">
                          {title}
                          {theme === id && <span aria-hidden="true">✓</span>}
                        </span>
                        <span className="theme-hint">{hint}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="settings-stack">
                <VpnSettingsPanel />
                <TelegramSettingsPanel />
              </div>
            </div>
          </div>
        ) : (
          <div className="h-full min-h-0 overflow-hidden">
            <TrafficWidget />
          </div>
        )}
      </div>
      {nav}
    </div>
  );
};

export default MainContent;
