import { createElement, type ReactNode } from "react";

const BYTES_PER_GB = 1024 ** 3;

/** 报告面板容器：统一各面板的 section / header / header meta 结构。 */
export function Panel(props: {
  children: ReactNode;
  meta?: string;
  title: string;
  wide?: boolean;
}) {
  return createElement(
    "section",
    { className: props.wide ? "panel wide" : "panel" },
    createElement(
      "div",
      { className: "panelHeader" },
      createElement("h2", null, props.title),
      props.meta ? createElement("span", null, props.meta) : null,
    ),
    props.children,
  );
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0GB";
  }
  return `${round(bytes / BYTES_PER_GB)}GB`;
}

export function formatDateTime(value: string | Date) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "n/a";
  }
  return date.toLocaleString("zh-CN", {
    hour12: false,
    timeZoneName: "short",
  });
}

export function formatDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) {
    return "0ms";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${round(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${round(seconds - minutes * 60)}s`;
}

export function formatNumber(value: number, suffix = "") {
  if (!Number.isFinite(value)) {
    return `0${suffix}`;
  }
  return `${round(value)}${suffix}`;
}

export function round(value: number, digits = 2) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
