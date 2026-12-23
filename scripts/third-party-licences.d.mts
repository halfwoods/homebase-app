export interface ShippedPackage {
  name: string;
  version: string;
  licence: string;
  text: string;
}
export function shippedPackages(root: string): ShippedPackage[];
export function thirdPartyLicences(root: string): string;
