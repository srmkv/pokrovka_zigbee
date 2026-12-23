import React, { useEffect, useState } from "react";
import { Summary, leakLabel } from "../Dashboard";

const API_BASE = (process.env.REACT_APP_API_BASE || "/api").replace(/\/$/, "");

// Обзор только про автоматизацию: активный сценарий, связки, протечки, журнал.
// Счётчики устройств online/offline и уведомления живут в разделе «Система».
const AutomationOverview: React.FC<{ summary: Summary | null }> = ({ summary }) => {
  const [links, setLinks] = useState({ enabled: 0, total: 0 });

  useEffect(() => {
    let mounted = true;
    async function fetchAll() {
      try {
        const r = await fetch(`${API_BASE}/zigbee/links`, { cache: "no-store" });
        if (r.ok) {
          const d = await r.json();
          const list = Array.isArray(d.links) ? d.links : [];
          if (mounted)
            setLinks({ enabled: list.filter((l: { enabled?: boolean }) => l.enabled).length, total: list.length });
        }
      } catch {
        /* ignore */
      }
    }
    fetchAll();
    const timer = window.setInterval(fetchAll, 5000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, []);

  const cards = [
    {
      title: "Сценарий",
      value: summary?.lastRun?.name || summary?.activeScenarioName || "—",
      hint: "последний запуск",
    },
    { title: "Связки", value: `${links.enabled}/${links.total}`, hint: "активных / всего" },
    { title: "Протечки", value: summary?.activeLeaks ?? "—", hint: leakLabel(summary) },
    { title: "Событий в журнале", value: summary?.eventsCount ?? "—", hint: "история автоматизаций" },
  ];

  return (
    <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
      {cards.map((card) => (
        <div
          key={card.title}
          className="rounded-xl border border-[#2a2b46] bg-darkblue px-4 py-3 shadow-sm min-w-0"
        >
          <div className="text-sm text-ink-soft">{card.title}</div>
          <div className="mt-1 text-2xl font-bold text-gray-150 break-words leading-tight">{card.value}</div>
          <div className="mt-1 text-sm text-ink-soft">{card.hint}</div>
        </div>
      ))}
    </div>
  );
};

export default AutomationOverview;
