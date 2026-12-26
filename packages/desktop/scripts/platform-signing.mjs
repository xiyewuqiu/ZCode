// macOS 签名/公证与 Linux 签名状态解析。
//
// 只读取环境变量是否存在，绝不读取、打印或落盘凭据值，也不硬编码证书。
// - macOS 只有在 CSC_LINK 与 CSC_KEY_PASSWORD 同时存在时才启用签名；
//   只有在签名开启且 APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID 齐全时才启用公证。
// - 一组凭据只配置了一部分视为配置错误，由 preflight fail fast，避免“以为签了其实没签”。
// - Linux 明确不签名（未实现 GPG / 仓库签名），只输出状态。
import process from "node:process";

export const MAC_SIGNING_ENV_VARS = Object.freeze(["CSC_LINK", "CSC_KEY_PASSWORD"]);
export const MAC_NOTARIZATION_ENV_VARS = Object.freeze([
  "APPLE_ID",
  "APPLE_APP_SPECIFIC_PASSWORD",
  "APPLE_TEAM_ID",
]);

function hasEnvValue(env, name) {
  return Boolean(env[name]?.trim());
}

function splitConfiguredEnvVars(env, names) {
  const present = [];
  const missing = [];
  for (const name of names) {
    if (hasEnvValue(env, name)) {
      present.push(name);
    } else {
      missing.push(name);
    }
  }
  return { present, missing };
}

function normalizeTargetOs(os) {
  const value = String(os ?? "").toLowerCase();
  if (value === "mac" || value === "macos" || value === "darwin" || value === "osx") {
    return "darwin";
  }
  if (value === "win" || value === "windows" || value === "win32") {
    return "win32";
  }
  if (value === "linux") {
    return "linux";
  }
  throw new Error(`Unsupported target OS for signing plan: ${os}`);
}

export function resolvePlatformSigningPlan({ os, env = process.env }) {
  const targetOs = normalizeTargetOs(os);
  if (targetOs === "win32") {
    return {
      os: targetOs,
      signingEnabled: false,
      notarizationEnabled: false,
      problems: [],
      status: null,
    };
  }
  if (targetOs === "linux") {
    // Linux 明确不做签名：不读取任何 GPG 凭据，避免假装支持未实现的签名链路。
    return {
      os: targetOs,
      signingEnabled: false,
      notarizationEnabled: false,
      problems: [],
      status: "Linux 产物签名=disabled（本切片未实现 GPG/仓库签名）",
    };
  }

  const signing = splitConfiguredEnvVars(env, MAC_SIGNING_ENV_VARS);
  const notarization = splitConfiguredEnvVars(env, MAC_NOTARIZATION_ENV_VARS);
  const problems = [];

  const signingConfigured = signing.present.length > 0;
  const signingComplete = signing.present.length === MAC_SIGNING_ENV_VARS.length;
  const notarizationConfigured = notarization.present.length > 0;
  const notarizationComplete =
    notarization.present.length === MAC_NOTARIZATION_ENV_VARS.length;

  if (signingConfigured && !signingComplete) {
    problems.push(
      `macOS 签名凭据不完整: 缺少 ${signing.missing.join(", ")}（签名只在 ${MAC_SIGNING_ENV_VARS.join(" + ")} 同时存在时启用）`,
    );
  }
  if (!signingConfigured && notarizationConfigured) {
    problems.push(
      `macOS 公证凭据已设置但缺少签名凭据 ${MAC_SIGNING_ENV_VARS.join(" + ")}，无法公证`,
    );
  }
  if (signingComplete && notarizationConfigured && !notarizationComplete) {
    problems.push(
      `macOS 公证凭据不完整: 缺少 ${notarization.missing.join(", ")}（公证需要 ${MAC_NOTARIZATION_ENV_VARS.join(" + ")} 同时存在）`,
    );
  }

  const signingEnabled = signingComplete && problems.length === 0;
  const notarizationEnabled = signingEnabled && notarizationComplete;

  let status;
  if (signingEnabled) {
    status = notarizationEnabled
      ? "macOS 签名=enabled（CSC_LINK + CSC_KEY_PASSWORD） 公证=enabled（APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID）"
      : "macOS 签名=enabled（CSC_LINK + CSC_KEY_PASSWORD） 公证=disabled（未完整配置 APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID）";
  } else if (problems.length > 0) {
    status = "macOS 签名/公证配置不完整，preflight 将失败";
  } else {
    status =
      "macOS 签名=disabled（未设置 CSC_LINK / CSC_KEY_PASSWORD） 公证=disabled，将产出未签名产物";
  }

  return {
    os: targetOs,
    signingEnabled,
    notarizationEnabled,
    problems,
    status,
  };
}

export function formatPlatformSigningStatus(plan) {
  if (!plan?.status) {
    return null;
  }
  return `[platform-signing] ${plan.status}`;
}
