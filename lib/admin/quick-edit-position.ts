import type { CSSProperties } from "react";

const PANEL_WIDTH = 352; // 22rem
const PANEL_MAX_HEIGHT = 512; // 32rem
const MARGIN = 8;
const GAP = 8;

/**
 * Posição do painel a partir de sm (640px): sempre dentro da tela. Abre para a
 * esquerda quando o botão está perto da borda direita, e para cima quando falta
 * espaço embaixo. Abaixo de sm o painel é uma folha presa ao rodapé (só CSS).
 */
export function quickEditPanelPosition(
  trigger: { left: number; right: number; top: number; bottom: number },
  viewport: { width: number; height: number },
): CSSProperties {
  const width = Math.min(PANEL_WIDTH, viewport.width - MARGIN * 2);
  const preferred = trigger.left + width > viewport.width - MARGIN ? trigger.right - width : trigger.left;
  const left = Math.max(MARGIN, Math.min(preferred, viewport.width - width - MARGIN));
  const below = viewport.height - trigger.bottom - GAP - MARGIN;
  const above = trigger.top - GAP - MARGIN;
  if (below >= Math.min(PANEL_MAX_HEIGHT, 320) || below >= above) {
    return { left, width, top: trigger.bottom + GAP, maxHeight: Math.min(PANEL_MAX_HEIGHT, Math.max(below, 160)) };
  }
  return { left, width, bottom: viewport.height - trigger.top + GAP, maxHeight: Math.min(PANEL_MAX_HEIGHT, above) };
}
