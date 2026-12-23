import React, { useMemo } from "react";
import { useOpenMeteo } from "../../hooks/useOpenMeteo";
import { useOpenMeteoAirQuality } from "../../hooks/useOpenMeteoAirQuality";
import LargeCard from "../LargeCard";
import SmallCard from "../SmallCard";
import { iconByWmo } from "./WeatherIconMap";
import SunProgressCard from "./SunCycleCard";
import LampsPanel from "../Light/LampsPanel";

const LAT = 56.3269;
const LON = 44.0075;

const hpaToMm = (hpa?: number | null) =>
  hpa == null ? null : hpa * 0.750061683;

const toCardinalRu = (deg?: number | null) => {
  if (deg == null || isNaN(deg)) return "";
  const dirs = ["С","ССВ","СВ","ВСВ","В","ВЮВ","ЮВ","ЮЮВ","Ю","ЮЮЗ","ЮЗ","ЗЮЗ","З","ЗСЗ","СЗ","ССЗ","С"];
  const idx = Math.round(((deg % 360) / 22.5)) % 16;
  return dirs[idx];
};

const getDayTitle = (isoDate: string, idx: number) => {
  const d = new Date(`${isoDate}T00:00:00`);
  const days = ["Вс","Пн","Вт","Ср","Чт","Пт","Сб"];
  if (idx === 0) return "Сегодня";
  if (idx === 1) return "Завтра";
  return `${days[d.getDay()]}, ${d.getDate()} ${d.toLocaleString("ru", { month: "short" })}`;
};

const aqiLabel = (aqi?: number | null) => {
  if (aqi == null) return "нет данных";
  if (aqi <= 20) return "отлично";
  if (aqi <= 40) return "хорошо";
  if (aqi <= 60) return "умеренно";
  if (aqi <= 80) return "средне";
  if (aqi <= 100) return "плохо";
  return "очень плохо";
};

const weatherGlyphs = {
  wind: "M3 8h10a3 3 0 1 0-3-3M2 12h17a3 3 0 1 1-3 3M5 16h4a3 3 0 1 1-3 3",
  humidity: "M12 2C10 5 5 10 5 14a7 7 0 1 0 14 0c0-4-5-9-7-12ZM9 14a3 3 0 0 0 3 3",
  visibility: "M2 12Q12-2 22 12Q12 26 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  pressure: "M4 19a10 10 0 1 1 16 0M12 4v3M5 7l2 2m12-2-2 2M12 14l3-4M3 14h2m14 0h2M8 20h8",
};

function metricLabel(text: string, glyph: keyof typeof weatherGlyphs) {
  return (
    <>
      <svg className="weather-glyph hidden" width="26" height="26" aria-hidden="true" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d={weatherGlyphs[glyph]} />
      </svg>
      {text}
    </>
  );
}

const WeatherTab: React.FC = () => {
  const { hourly, daily, loading, error } = useOpenMeteo(LAT, LON, 48, 7);
  const air = useOpenMeteoAirQuality(LAT, LON);

  const now = useMemo(() => {
    if (Array.isArray(hourly) && hourly.length) {
      type Pt = {
        time?: string; iso?: string; datetime?: string;
        tC?: number | null; apparentTC?: number | null;
        windMs?: number | null; windDirDeg?: number | null;
        rh?: number | null; pressureHpa?: number | null;
        pressureMslHpa?: number | null; visibilityM?: number | null;
        uvIndex?: number | null;
      };
      const getMs = (p: Pt) => {
        const s = p.time || p.iso || p.datetime;
        const d = s ? new Date(s) : null;
        return d && isFinite(d.getTime()) ? d.getTime() : Number.POSITIVE_INFINITY;
      };
      const idx = hourly.reduce<{ i: number; diff: number }>(
        (acc, p: any, i: number) => {
          const diff = Math.abs(getMs(p) - Date.now());
          return diff < acc.diff ? { i, diff } : acc;
        },
        { i: 0, diff: Number.POSITIVE_INFINITY }
      ).i;

      const p = hourly[idx] as Pt;
      const windMs = p.windMs == null ? 0 : +Number(p.windMs).toFixed(1);
      const windDirDeg = p.windDirDeg == null ? null : Number(p.windDirDeg);
      const humidity = p.rh == null ? 0 : Math.round(Number(p.rh));
      const pressureHpa = p.pressureHpa ?? p.pressureMslHpa ?? null;
      const pressureMm = pressureHpa == null ? 0 : Math.round(hpaToMm(Number(pressureHpa))!);
      const visibility = p.visibilityM == null ? 0 : Math.round(Number(p.visibilityM));
      const tempC = p.tC == null ? 0 : Math.round(Number(p.tC));
      const feelsC = p.apparentTC == null ? null : Math.round(Number(p.apparentTC));
      const uvIndex = p.uvIndex == null ? 0 : +Number(p.uvIndex).toFixed(1);

      return { windMs, windDirDeg, humidity, pressureMm, visibility, tempC, feelsC, uvIndex };
    }

    return { windMs: 0, windDirDeg: null, humidity: 0, pressureMm: 0, visibility: 0, tempC: 0, feelsC: null, uvIndex: 0 };
  }, [hourly]);

  const rise = daily?.[0]?.sunrise ?? null;
  const set = daily?.[0]?.sunset ?? null;

  const visibilityNum = now.visibility >= 5000 ? +(now.visibility / 1000).toFixed(1) : now.visibility;
  const visibilityUnit = now.visibility >= 5000 ? " км" : " м";

  const next12Hours = useMemo(() => {
    const currentHourTs = Date.now();
    return (hourly || [])
      .filter((point) => new Date(point.time).getTime() >= currentHourTs)
      .slice(0, 12);
  }, [hourly]);

  const rainMax = useMemo(() => {
    return next12Hours.reduce((max, item) => Math.max(max, item.pop ?? 0), 0);
  }, [next12Hours]);

  const rainTotal = useMemo(() => {
    return +next12Hours.reduce((sum, item) => sum + (item.precipMm ?? 0), 0).toFixed(1);
  }, [next12Hours]);

  return (
    <div className="weather-page w-full h-full min-h-0 overflow-auto">
      <div className="w-full mt-1 mb-4 shrink-0">
        {loading && (
          <div className="flex justify-center items-center w-full h-32">Загрузка прогноза…</div>
        )}
        {error && !loading && (
          <div className="flex justify-center items-center w-full h-32 text-red-400">
            Не удалось получить данные погоды
          </div>
        )}
        {!loading && !error && (
          <div aria-label="Прогноз на неделю" role="region" className="weather-days grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-7 gap-3 w-full">
            {(daily ?? []).slice(0, 7).map((d: any, idx: number) => {
              const icon = `/images/${iconByWmo(d.wcode)}`;
              const tMax = d.tMaxC == null ? 0 : Math.round(d.tMaxC);
              const tMin = d.tMinC == null ? 0 : Math.round(d.tMinC);
              return (
                <SmallCard
                  key={d.date}
                  dayTitle={getDayTitle(d.date, idx)}
                  img={icon}
                  max={tMax}
                  min={tMin}
                  temp="C"
                />
              );
            })}
          </div>
        )}
      </div>

      <div className="mt-2 pr-1">
        <div className="weather-details grid grid-cols-12 gap-4 auto-rows-[minmax(180px,auto)]">
          <div className="weather-sun col-span-12 xl:col-span-3 grid grid-cols-1 gap-4 auto-rows-[1fr]">
            <LargeCard className="weather-feels h-full" title="Ощущается как" num={(now.feelsC ?? now.tempC ?? 0)} desc="°C" />
            <div className="h-full">
              {rise || set ? (
                <SunProgressCard sunrise={rise} sunset={set} />
              ) : (
                <div className="bg-[#22243c] rounded-xl p-5 text-gray-350 h-full flex items-center justify-center">
                  Данные о восходе/закате недоступны
                </div>
              )}
            </div>
          </div>

          <div className="weather-metrics col-span-12 xl:col-span-5 grid grid-cols-1 lg:grid-cols-2 gap-4 auto-rows-[1fr]">
            <LargeCard className="h-full" title={metricLabel("Ветер", "wind")} num={now.windMs ?? 0} desc="м/с">
              <div className="flex justify-between space-x-5 items-center">
                <div className="bg-gray-500 rounded-full w-[30px] h-[30px] flex justify-center items-center">
                  <i className="fas fa-location-arrow" />
                  <svg className="weather-bearing hidden" aria-hidden="true" viewBox="0 0 24 24" width="17" height="17"
                    style={{ transform: `rotate(${now.windDirDeg || 0}deg)` }} fill="currentColor">
                    <path d="M12 1 21 22 12 17 3 22Z" />
                  </svg>
                </div>
                <p className="text-gray-150 text-sm">{toCardinalRu(now.windDirDeg) || ""}</p>
              </div>
            </LargeCard>

            <LargeCard className="h-full" title={metricLabel("Влажность", "humidity")} num={now.humidity ?? 0} desc="%">
              <div className="self-stretch text-gray-250 text-xs space-y-1">
                <div className="flex justify-between space-x-5 items-center px-1">
                  <p>0</p><p>50</p><p>100</p>
                </div>
                <div className="w-full h-2 bg-gray-150 rounded-full overflow-hidden">
                  <div className="bg-[#FFEC65] h-2" style={{ width: `${now.humidity ?? 0}%` }} />
                </div>
                <p className="text-right">%</p>
              </div>
            </LargeCard>

            <LargeCard className="h-full" title={metricLabel("Видимость", "visibility")} num={visibilityNum ?? 0} desc={visibilityUnit} />
            <LargeCard className="h-full" title={metricLabel("Давление", "pressure")} num={now.pressureMm ?? 0} desc=" мм" />
          </div>

          <div className="weather-outlook col-span-12 xl:col-span-4 grid grid-cols-1 gap-4 auto-rows-[1fr]">
            <div className="bg-[#22243c] rounded-xl py-5 px-6 h-full flex flex-col">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <div className="text-gray-250 text-sm">Осадки ближайшие 12 часов</div>
                  <div className="weather-kicker text-gray-400 text-xs mt-1">Новый погодный блок</div>
                </div>
                <div className="text-right">
                  <div className="text-2xl font-bold text-gray-150">{rainMax}%</div>
                  <div className="text-xs text-gray-400">макс. вероятность</div>
                </div>
              </div>
              <div className="weather-hours grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2 mt-2">
                {next12Hours.slice(0, 6).map((point) => (
                  <div key={point.time} className="rounded-lg bg-[#1b1d31] p-2 text-center">
                    <div className="text-[11px] text-gray-400">
                      {new Date(point.time).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
                    </div>
                    <div className="mt-2 text-sm font-semibold text-gray-150">{point.pop ?? 0}%</div>
                    <div className="text-[11px] text-gray-400 mt-1">{(point.precipMm ?? 0).toFixed(1)} мм</div>
                  </div>
                ))}
              </div>
              <div className="mt-auto pt-4 text-sm text-gray-300">Суммарно за 12 часов: <span className="font-semibold">{rainTotal} мм</span></div>
            </div>

            <div className="bg-[#22243c] rounded-xl py-5 px-6 h-full flex flex-col">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <div className="text-gray-250 text-sm">УФ и качество воздуха</div>
                  <div className="weather-kicker text-gray-400 text-xs mt-1">Новый погодный блок</div>
                </div>
                <div className="text-right">
                  <div className="text-2xl font-bold text-gray-150">{now.uvIndex}</div>
                  <div className="text-xs text-gray-400">УФ-индекс</div>
                </div>
              </div>
              <div className="weather-air grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-lg bg-[#1b1d31] p-3">
                  <div className="text-xs text-gray-400">AQI</div>
                  <div className="text-xl font-semibold text-gray-150 mt-2">{air.current?.europeanAqi ?? "—"}</div>
                  <div className="text-xs text-gray-300 mt-1">{aqiLabel(air.current?.europeanAqi)}</div>
                </div>
                <div className="rounded-lg bg-[#1b1d31] p-3">
                  <div className="text-xs text-gray-400">PM2.5</div>
                  <div className="text-xl font-semibold text-gray-150 mt-2">{air.current?.pm25 ?? "—"}</div>
                  <div className="text-xs text-gray-300 mt-1">мкг/м³</div>
                </div>
                <div className="rounded-lg bg-[#1b1d31] p-3">
                  <div className="text-xs text-gray-400">PM10</div>
                  <div className="text-xl font-semibold text-gray-150 mt-2">{air.current?.pm10 ?? "—"}</div>
                  <div className="text-xs text-gray-300 mt-1">мкг/м³</div>
                </div>
              </div>
              <div className="mt-auto pt-4 text-sm text-gray-300">
                {air.loading ? "Обновляю данные по воздуху…" : air.error ? "Данные по воздуху недоступны" : "Показатели полезны для прогулок и проветривания."}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="mt-3 shrink-0">
        <LampsPanel />
      </div>
    </div>
  );
};

export default WeatherTab;
