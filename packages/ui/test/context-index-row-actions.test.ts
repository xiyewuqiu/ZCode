/**
 * 索引管理页行内动作规则：未启用行也必须能删除索引。
 *
 * 关闭索引只停构建与监听、磁盘库还在，用户不能被迫「先启用再删除」。这里钉死可见性/可用性，
 * 组件只做渲染（React 渲染接线走设置页 E2E / 人工验证）。
 */
import { describe, expect, it } from "vitest";
import { resolveIndexRowActions } from "@/context-engine-settings/indexRowActions.js";

const base = {
  supportsIndexToggle: true,
  supportsDelete: true,
  busy: false,
};

describe("resolveIndexRowActions", () => {
  it("未启用行：显示启用与删除，删除不被 neverIndexed 挡住", () => {
    const actions = resolveIndexRowActions({
      ...base,
      indexEnabled: false,
      neverIndexed: true,
    });
    expect(actions.enable).toBe(true);
    expect(actions.delete).toBe(true);
    expect(actions.deleteDisabled).toBe(false);
  });

  it("已启用但从未建库：删除按灰（避免删了没东西的错觉）", () => {
    const actions = resolveIndexRowActions({
      ...base,
      indexEnabled: true,
      neverIndexed: true,
    });
    expect(actions.enable).toBe(false);
    expect(actions.delete).toBe(true);
    expect(actions.deleteDisabled).toBe(true);
  });

  it("已建库的已启用行与忙碌态", () => {
    expect(
      resolveIndexRowActions({ ...base, indexEnabled: true, neverIndexed: false })
        .deleteDisabled,
    ).toBe(false);
    expect(
      resolveIndexRowActions({ ...base, indexEnabled: false, busy: true, neverIndexed: false })
        .deleteDisabled,
    ).toBe(true);
  });

  it("Host 不支持删除时不伪造按钮；旧 Host（无开关）不显示启用", () => {
    expect(
      resolveIndexRowActions({
        supportsIndexToggle: false,
        supportsDelete: false,
        indexEnabled: true,
        busy: false,
        neverIndexed: false,
      }),
    ).toEqual({ enable: false, delete: false, deleteDisabled: false });
  });
});
