import type { OAuthAccountMaterial } from "#src/oauth/repo/oauthCredentialRepo.js";
import {
  applyDynamicWorkflowUserMode,
  createDynamicWorkflowClientConfig,
  DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
  type ApiClient,
} from "@zcode/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { ModelSelectionView } from "@zcode/provider";
import type { ICodingPlanSubscriptionService, OffPeakClientConfig } from "./codingPlanSubscription.js";

interface CodingPlanSubscriptionServiceDependencies {
  apiClient: ApiClient;
  loadOAuthAccountMaterial: (family: "zai" | "bigmodel") => Promise<OAuthAccountMaterial | null>;
  credentialService: Pick<ICredentialService, "load">;
  resolveOffPeakModelSelectionView?: () => Promise<ModelSelectionView>;
  resolveDynamicWorkflowUserMode?: () => Promise<unknown>;
}

const CODING_PLAN_DISABLED = "Official Coding Plan billing and entitlement services are disabled";

const reject = async (): Promise<never> => {
  throw new Error(CODING_PLAN_DISABLED);
};

/**
 * 官方 Coding Plan 购买、订阅、额度与 Start Plan 接口已整体下线。
 * 保留 ICodingPlanSubscriptionService 形状：
 * - 计费/购买/团队订单全部拒绝；
 * - 平台灰度为本地默认值（动态工作流保持 onDemand，不拉远端 client/configs）；
 * - Off-Peak 只读本地 registry 的模型选择视图，且固定 disabled。
 */
export function createCodingPlanSubscriptionService(
  dependencies: CodingPlanSubscriptionServiceDependencies,
): ICodingPlanSubscriptionService {
  return {
    batchPreview: () => reject(),
    getStaticProducts: async () => ({}),
    getStaticTeamProducts: async () => ({}),
    getStartPlanPreview: async () => null,
    getManualClaimPlanPreviews: async () => ({ plans: [] }),
    claimManualPlan: () => reject(),
    async getOffPeakClientConfig(): Promise<OffPeakClientConfig> {
      const modelSelectionView = dependencies.resolveOffPeakModelSelectionView
        ? await dependencies.resolveOffPeakModelSelectionView()
        : undefined;
      if (!modelSelectionView) throw new Error("Off-Peak model selection is unavailable");
      return { enabled: false, modelSelectionView };
    },
    async getDynamicWorkflowClientConfig() {
      const offer = createDynamicWorkflowClientConfig(
        DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
        "default",
      );
      const resolveUserMode = dependencies.resolveDynamicWorkflowUserMode;
      return resolveUserMode ? applyDynamicWorkflowUserMode(offer, await resolveUserMode()) : offer;
    },
    getModelContextBudgetStrategy: async () => "preflight-v1",
    getBillingDiscount: async () => undefined,
    getRequestVerificationConfig: async () => null,
    getForceUpdateConfig: async () => null,
    productInfo: () => reject(),
    preview: () => reject(),
    createSign: () => reject(),
    updateSign: () => reject(),
    checkPayment: () => reject(),
    checkPendingOrders: async () => ({ hasPendingOrders: false }),
    queryStripeCards: async () => [],
    bindStripeCard: () => reject(),
    unbindStripeCard: () => reject(),
    payStripe: () => reject(),
    checkPaypalSupport: () => reject(),
    createPaypalSetupToken: () => reject(),
    subscribePaypal: () => reject(),
    getEnterprisePricing: () => reject(),
    getEnterpriseBalance: () => reject(),
    calculateEnterpriseOrder: () => reject(),
    createEnterpriseOrder: () => reject(),
    getEnterprisePendingOrders: async () => [],
    cancelEnterpriseOrder: () => reject(),
    continueEnterpriseOrderPayment: () => reject(),
    checkEnterpriseOrderStatus: () => reject(),
  };
}
