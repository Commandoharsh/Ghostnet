export interface NodeIdentity {
  nodeId: string;
  signingPublicKey: string;
  exchangePublicKey: string;
  createdAt: string;
}
export interface PrivateIdentityMaterial {
  signingPrivateKey: CryptoKey;
  exchangePrivateKey: CryptoKey;
}
export interface GeneratedIdentity {
  publicIdentity: NodeIdentity;
  privateMaterial: PrivateIdentityMaterial;
}
