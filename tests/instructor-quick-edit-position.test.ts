import assert from "node:assert/strict";
import test from "node:test";

import { quickEditPanelPosition } from "@/lib/admin/quick-edit-position";

const at = (left: number, top: number) => ({ left, right: left + 80, top, bottom: top + 28 });

test("seletor de instrutores: sempre dentro da tela, abre para a esquerda perto da borda direita", () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 768, height: 1024 }, { width: 640, height: 480 }]) {
    for (const trigger of [at(8, 40), at(viewport.width - 90, 40), at(viewport.width / 2, viewport.height - 40)]) {
      const style = quickEditPanelPosition(trigger, viewport);
      const left = style.left as number;
      const width = style.width as number;
      assert.ok(left >= 8 && left + width <= viewport.width - 8, `horizontal ${JSON.stringify({ viewport, trigger, style })}`);
      const top = "top" in style ? (style.top as number) : viewport.height - (style.bottom as number) - (style.maxHeight as number);
      assert.ok(top >= 8 && top + (style.maxHeight as number) <= viewport.height - 8 + 1, `vertical ${JSON.stringify({ viewport, trigger, style })}`);
    }
  }
  const right = quickEditPanelPosition(at(1190, 40), { width: 1280, height: 800 });
  assert.equal((right.left as number) + (right.width as number), 1270, "alinha pela direita do botão");
  const bottom = quickEditPanelPosition(at(600, 760), { width: 1280, height: 800 });
  assert.ok("bottom" in bottom, "sem espaço embaixo, abre para cima");
});
