// src/blockchain/GasPriceOracle.ts
import { ethers } from 'ethers';
import { sonicGas } from '../gas/SonicGasCalculator';

export class GasPriceOracle {
  private provider: ethers.JsonRpcProvider;
  private gasPriceCache: {
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    timestamp: number;
  } | null = null;
  private cacheDuration = 15000; // 15 seconds

  constructor(rpcUrl: string) {
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
  }

  async getGasPrice(): Promise<{
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;
  }> {
    // Check cache
    if (this.gasPriceCache &&
        Date.now() - this.gasPriceCache.timestamp < this.cacheDuration) {
      return {
        maxFeePerGas: this.gasPriceCache.maxFeePerGas.toString(),
        maxPriorityFeePerGas: this.gasPriceCache.maxPriorityFeePerGas.toString()
      };
    }

    try {
      // Use the centralized Sonic gas calculator
      const gasPrice = await sonicGas.calculateGasPrice();
      
      // Cache the result
      this.gasPriceCache = {
        maxFeePerGas: BigInt(gasPrice.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(gasPrice.maxPriorityFeePerGas),
        timestamp: Date.now()
      };

      return gasPrice;

    } catch (error) {
      console.error('Failed to fetch Sonic gas price:', error);

      // Use Sonic fallback from centralized calculator
      return sonicGas.getFallbackGasPrice();
    }
  }

  async estimateGasForUserOp(
    userOp: any
  ): Promise<{
    preVerificationGas: string;
    verificationGasLimit: string;
    callGasLimit: string;
  }> {
    // Use the centralized Sonic gas calculator
    return sonicGas.estimateUserOperationGas(userOp, false);
  }

  // Helper method to get Sonic config for debugging
  getSonicConfig() {
    return sonicGas.getConfig();
  }
}
