import { type ApiClient } from "@zcode/shared";

/**
 * 官方账号 Provider 业务接口（customer/project/subscription/API Key）已下线。
 * 保留 AccountProviderApiClient，但不再发起任何请求；fetchRemoteData 恒为 null，
 * 让调用方按「远端不可用」降级到本地配置。
 */
export class AccountProviderApiClient {
  constructor(readonly apiClient: ApiClient) {}

  async fetchRemoteData<T>(_url: string, _init: RequestInit): Promise<T | null> {
    return null;
  }
}
