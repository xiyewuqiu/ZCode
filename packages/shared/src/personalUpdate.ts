/**
 * 个人构建的唯一更新来源。
 *
 * 更新器从 GitHub Releases 读取 electron-builder 生成的 latest*.yml，
 * 手动升级、架构不匹配下载和更新日志入口也统一指向同一发布页，
 * 不再回落到上游官网或上游更新服务。
 */
export const PERSONAL_UPDATE_REPOSITORY_OWNER = "xiyewuqiu";
export const PERSONAL_UPDATE_REPOSITORY_NAME = "ZCode";

/** GitHub 最新 Release 页面，用于手动下载和更新日志。 */
export const PERSONAL_UPDATE_RELEASES_URL =
  `https://github.com/${PERSONAL_UPDATE_REPOSITORY_OWNER}/${PERSONAL_UPDATE_REPOSITORY_NAME}/releases/latest`;

/** electron-updater generic provider 的 feed 根地址。 */
export const PERSONAL_UPDATE_FEED_URL = `${PERSONAL_UPDATE_RELEASES_URL}/download`;
