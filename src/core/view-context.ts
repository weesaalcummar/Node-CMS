import { CMS_VERSION, PRODUCT_NAME } from './constants.js';

// The running code can differ from both the installation config and a release awaiting reload.
export function buildViewContext(data: Record<string, unknown>) {
  return {
    ...data,
    productName: data.productName ?? PRODUCT_NAME,
    cmsVersion: CMS_VERSION,
  };
}
