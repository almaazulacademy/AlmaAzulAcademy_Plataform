"use client";

import { useState } from "react";

import { inputClass, labelClass } from "@/components/admin/form-styles";

type PeriodParam = "30dias" | "mes" | "personalizado" | "tudo";

/**
 * Período do Histórico: mostra só os campos do período escolhido, e só eles vão
 * para a URL. O servidor valida tudo de novo; um mês ou intervalo inválido volta
 * aos últimos 30 dias, com aviso.
 */
export function HistoryPeriodFields({ period, month, from, to, currentMonth }: { period: PeriodParam; month: string; from: string; to: string; currentMonth: string }) {
  const [value, setValue] = useState<PeriodParam>(period);
  return (
    <>
      <label>
        <span className={labelClass}>Período</span>
        <select name="periodo" value={value} onChange={(event) => setValue(event.target.value as PeriodParam)} className={inputClass}>
          <option value="30dias">Últimos 30 dias</option>
          <option value="mes">Mês</option>
          <option value="personalizado">Período personalizado</option>
          <option value="tudo">Todo o histórico</option>
        </select>
      </label>
      {value === "mes" ? (
        <label>
          <span className={labelClass}>Mês</span>
          <input type="month" name="mes" defaultValue={month || currentMonth} required className={inputClass} />
        </label>
      ) : null}
      {value === "personalizado" ? (
        <>
          <label>
            <span className={labelClass}>De</span>
            <input type="date" name="de" defaultValue={from} className={inputClass} />
          </label>
          <label>
            <span className={labelClass}>Até</span>
            <input type="date" name="ate" defaultValue={to} className={inputClass} />
          </label>
        </>
      ) : null}
    </>
  );
}
