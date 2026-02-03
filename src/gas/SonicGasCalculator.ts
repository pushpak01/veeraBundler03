// src/gas/SonicGasCalculator.ts
import { ethers } from 'ethers';
import {
    ENTRYPOINT_CONSTANTS,
    calculateBundleGas,
    estimateUserOpGas,
    calculateEffectiveGasPrice,
    calculateRequiredPrefund
} from '../types/index';

/**
 * Sonic Gas Calculator with correct EntryPoint v0.8.28 calculations
 */
export class SonicGasCalculator {
    private provider: ethers.JsonRpcProvider | null = null;

    constructor(provider?: ethers.JsonRpcProvider) {
        if (provider) {
            this.provider = provider;
        }
    }

    /**
     * Calculate Sonic-compliant gas price using eth_feeHistory
     * EIP-1559: maxFeePerGas = maxPriorityFeePerGas + baseFee (at minimum)
     */
    async calculateGasPrice(): Promise<{
        maxFeePerGas: string;
        maxPriorityFeePerGas: string;
        baseFee: string;
        isSonicCompliant: boolean;
    }> {
        if (!this.provider) {
            return this.getFallbackGasPrice();
        }

        try {
            // 🔥 SONIC REQUIREMENT: Use eth_feeHistory for EIP-1559
            const feeHistory = await this.provider.send("eth_feeHistory", [
                "0x4",      // 4 blocks for better average
                "latest",   // Latest block
                [50]        // 50th percentile
            ]);

            // Get average base fee from last few blocks
            const recentBaseFees = feeHistory.baseFeePerGas.slice(-4);
            const totalBaseFee = recentBaseFees.reduce((sum: bigint, fee: string) =>
                sum + BigInt(fee), 0n);
            const avgBaseFee = totalBaseFee / BigInt(recentBaseFees.length);

            console.log(`📊 Raw average base fee: ${ethers.formatUnits(avgBaseFee, 'gwei')} gwei`);

            // Apply Sonic's buffer
            let bufferedBaseFee = avgBaseFee;

            // Ensure minimum 55 Gwei TOTAL
            const sonicMinTotal = 55000000000n; // 55 Gwei in wei

            // Priority fee for Sonic (standard is 2 Gwei)
            const priorityFee = 2000000000n; // 2 Gwei

            // Calculate required base fee to meet 55 Gwei total
            const requiredBaseFee = sonicMinTotal - priorityFee;

            if (bufferedBaseFee < requiredBaseFee) {
                console.log(`⚠️ Base fee too low, using Sonic minimum: ${ethers.formatUnits(requiredBaseFee, 'gwei')} gwei base`);
                bufferedBaseFee = requiredBaseFee;
            }

            // Final max fee = base + priority
            const maxFeePerGas = bufferedBaseFee + priorityFee;

            console.log(`✅ Sonic Gas Price Calculated (EIP-1559):`);
            console.log(`   Base Fee: ${ethers.formatUnits(bufferedBaseFee, 'gwei')} gwei`);
            console.log(`   Priority Fee: ${ethers.formatUnits(priorityFee, 'gwei')} gwei`);
            console.log(`   Max Fee Per Gas: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Total: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei (must be ≥ 55 gwei)`);

            const isSonicCompliant = maxFeePerGas >= sonicMinTotal;

            if (!isSonicCompliant) {
                console.warn(`⚠️ Gas price NOT Sonic compliant: ${ethers.formatUnits(maxFeePerGas, 'gwei')}gwei < 55gwei`);
            }

            return {
                maxFeePerGas: maxFeePerGas.toString(),
                maxPriorityFeePerGas: priorityFee.toString(),
                baseFee: bufferedBaseFee.toString(),
                isSonicCompliant
            };

        } catch (error) {
            console.error('❌ Failed to fetch Sonic gas price:', error);
            return this.getFallbackGasPrice();
        }
    }

    /**
     * Get fallback gas prices (when RPC fails)
     */
    getFallbackGasPrice(): {
        maxFeePerGas: string;
        maxPriorityFeePerGas: string;
        baseFee: string;
        isSonicCompliant: boolean;
    } {
        // Sonic minimum: 55 gwei total
        const baseFee = 53000000000n; // 53 Gwei base
        const priorityFee = 2000000000n; // 2 Gwei
        const maxFeePerGas = baseFee + priorityFee; // 55 Gwei total

        console.log(`🔄 Using Sonic fallback: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei total`);

        return {
            maxFeePerGas: maxFeePerGas.toString(),
            maxPriorityFeePerGas: priorityFee.toString(),
            baseFee: baseFee.toString(),
            isSonicCompliant: true
        };
    }

    /**
     * EntryPoint v0.8.28 63/64 rule: gas limit must be > (innerGas * 64 / 63)
     * EntryPoint checks: gasleft() * 63 / 64 < innerGas
     */
    applySixtyThreeSixtyFourRule(innerGas: bigint): bigint {
        // EntryPoint requires: gasleft() * 63 / 64 >= innerGas
        // So we need: gasLimit >= (innerGas * 64) / 63

        const withRule = (innerGas * 64n) / 63n;

        console.log(`🔢 63/64 Rule applied:`);
        console.log(`   Inner gas: ${innerGas}`);
        console.log(`   After rule: ${withRule}`);
        console.log(`   Multiplier: ${(withRule * 10000n / innerGas) / 10000n}x`);

        return withRule;
    }

    /**
     * Estimate gas for UserOperation with EntryPoint v0.8.28 overhead
     */
    estimateUserOperationGas(userOp: any, hasPaymaster: boolean = false): {
        callGasLimit: string;
        verificationGasLimit: string;
        preVerificationGas: string;
        totalEstimate: string;
        paymasterVerificationGasLimit?: string;
        paymasterPostOpGasLimit?: string;
    } {
        const baseEstimate = estimateUserOpGas(userOp, hasPaymaster);

        // Calculate total with EntryPoint CORRECT 63/64 rule
        const callGas = BigInt(baseEstimate.callGasLimit);
        const verificationGas = BigInt(baseEstimate.verificationGasLimit);
        const preVerificationGas = BigInt(baseEstimate.preVerificationGas);

        // CORRECT: (callGas + postOpGas + INNER_GAS_OVERHEAD) * 64 / 63
        let postOpGas = 0n;
        if (hasPaymaster) {
            postOpGas = BigInt(baseEstimate.paymasterPostOpGasLimit || '0');
        }

        const innerRequired = callGas + postOpGas + ENTRYPOINT_CONSTANTS.INNER_GAS_OVERHEAD;
        const entryPointOverhead = this.applySixtyThreeSixtyFourRule(innerRequired);

        let totalGas = verificationGas + preVerificationGas + entryPointOverhead;

        // Add paymaster verification gas if present
        if (hasPaymaster) {
            totalGas += BigInt(baseEstimate.paymasterVerificationGasLimit || '0');
        }

        console.log(`🔥 EntryPoint v0.8.28 Gas Estimate:`);
        console.log(`   Call Gas: ${callGas}`);
        console.log(`   PostOp Gas: ${postOpGas}`);
        console.log(`   Inner Required: ${innerRequired}`);
        console.log(`   EntryPoint Overhead (63/64): ${entryPointOverhead}`);
        console.log(`   Total: ${totalGas}`);

        return {
            ...baseEstimate,
            totalEstimate: totalGas.toString()
        };
    }

    /**
     * Estimate total gas for a bundle (uses fixed calculateBundleGas from types)
     */
    estimateBundleGas(userOps: any[]): {
        totalGas: string;
        perOpGas: string[];
        needsPenaltyBuffer: boolean;
        isWithinLimit: boolean;
    } {
        const result = calculateBundleGas(userOps);

        const isWithinLimit = result.totalGas <= ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS;

        if (!isWithinLimit) {
            console.warn(`⚠️ Bundle gas ${result.totalGas} exceeds limit ${ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS}`);
        }

        return {
            totalGas: result.totalGas.toString(),
            perOpGas: result.perOpGas.map(g => g.toString()),
            needsPenaltyBuffer: result.needsPenaltyBuffer,
            isWithinLimit
        };
    }

    /**
     * Add execution buffer to gas estimate
     */
    addExecutionBuffer(estimatedGas: bigint, bufferPercent: number = 20): bigint {
        const buffer = (estimatedGas * BigInt(100 + bufferPercent)) / 100n;

        // Cap at Sonic's max bundle gas
        return buffer > ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS
            ? ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS
            : buffer;
    }

    /**
     * Validate if gas prices meet EntryPoint v0.8.28 and Sonic requirements
     * ✅ FIXED: Initialize warnings array
     */
    validateGasPrice(
        maxFeePerGas: bigint,
        maxPriorityFeePerGas: bigint,
        currentBaseFee?: bigint
    ): {
        isValid: boolean;
        errors: string[];
        warnings: string[];
        effectiveGasPrice?: bigint;
    } {
        const errors: string[] = [];
        const warnings: string[] = []; // ✅ FIXED: Initialize array

        // Calculate effective gas price per EntryPoint formula
        let effectiveGasPrice: bigint | undefined;
        if (currentBaseFee !== undefined) {
            // EntryPoint formula: min(maxFeePerGas, maxPriorityFeePerGas + baseFee)
            const priorityPlusBase = maxPriorityFeePerGas + currentBaseFee;
            effectiveGasPrice = maxFeePerGas < priorityPlusBase ? maxFeePerGas : priorityPlusBase;

            console.log(`📊 Gas Price Validation:`);
            console.log(`   Max Fee: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Max Priority: ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')} gwei`);
            console.log(`   Base Fee: ${ethers.formatUnits(currentBaseFee, 'gwei')} gwei`);
            console.log(`   Effective (EntryPoint): ${ethers.formatUnits(effectiveGasPrice, 'gwei')} gwei`);

            // SONIC: Minimum 55 gwei TOTAL (effective gas price)
            const sonicMinTotal = 55000000000n; // 55 gwei

            if (effectiveGasPrice < sonicMinTotal) {
                errors.push(`Effective gas price ${ethers.formatUnits(effectiveGasPrice, 'gwei')}gwei < Sonic minimum 55 gwei`);
            } else if (effectiveGasPrice < (sonicMinTotal * 120n / 100n)) {
                warnings.push(`Effective gas price ${ethers.formatUnits(effectiveGasPrice, 'gwei')}gwei is close to Sonic minimum 55 gwei (add 10% buffer)`);
            }
        } else {
            // Without current base fee, check maxFeePerGas against Sonic minimum
            const sonicMinTotal = 55000000000n; // 55 gwei
            if (maxFeePerGas < sonicMinTotal) {
                warnings.push(`Max fee may be too low. Sonic minimum is 55 gwei total`);
            }
        }

        // Check if values fit in 120 bits (EntryPoint requirement)
        const maxUint120 = (1n << 120n) - 1n;
        if (maxFeePerGas > maxUint120) {
            errors.push(`maxFeePerGas ${maxFeePerGas} exceeds 120 bits (max: ${maxUint120})`);
        }
        if (maxPriorityFeePerGas > maxUint120) {
            errors.push(`maxPriorityFeePerGas ${maxPriorityFeePerGas} exceeds 120 bits (max: ${maxUint120})`);
        }

        // Check priority fee is reasonable
        if (maxPriorityFeePerGas > 3000000000n) { // 3 Gwei
            warnings.push(`Priority fee ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')}gwei is high (typical 0.1-2 gwei)`);
        }

        return {
            isValid: errors.length === 0,
            errors,
            warnings,
            effectiveGasPrice
        };
    }

    /**
     * Validate Sonic gas price specifically
     */
    validateSonicGasPrice(
        maxFeePerGas: bigint,
        maxPriorityFeePerGas: bigint
    ): {
        isValid: boolean;
        errors: string[];
        warnings: string[];
        effectiveGasPrice?: bigint;
    } {
        const errors: string[] = [];
        const warnings: string[] = []; // ✅ FIXED: Initialize array

        // Quick check: maxFeePerGas should be at least 55 gwei
        const sonicMinTotal = 55000000000n; // 55 gwei

        if (maxFeePerGas < sonicMinTotal) {
            errors.push(`Max fee ${ethers.formatUnits(maxFeePerGas, 'gwei')}gwei < Sonic minimum 55 gwei`);
        }

        // Priority fee should be reasonable (0.1 - 2 gwei typical)
        const minPriority = 100000000n; // 0.1 gwei
        const maxPriority = 3000000000n; // 3 gwei

        if (maxPriorityFeePerGas < minPriority) {
            warnings.push(`Priority fee ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')}gwei is very low`);
        }
        if (maxPriorityFeePerGas > maxPriority) {
            warnings.push(`Priority fee ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')}gwei is very high`);
        }

        return {
            isValid: errors.length === 0,
            errors,
            warnings,
            effectiveGasPrice: maxFeePerGas // Approximation
        };
    }

    /**
     * Format gas values for logging
     */
    formatGasForLogging(gas: bigint | string): string {
        const gasBigInt = typeof gas === 'string' ? BigInt(gas) : gas;
        return `${ethers.formatUnits(gasBigInt, 'gwei')} gwei`;
    }

    /**
     * Calculate required prefund for a UserOperation
     * Uses the CORRECT function from types
     */
    calculateRequiredPrefund(userOp: any, gasPrice: bigint): bigint {
        return calculateRequiredPrefund(userOp, gasPrice);
    }

    /**
     * Check if bundle size is within limits
     */
    validateBundleSize(userOps: any[]): {
        isValid: boolean;
        error?: string;
        maxAllowed: number;
        current: number;
    } {
        const current = userOps.length;
        const maxAllowed = ENTRYPOINT_CONSTANTS.MAX_OPS_PER_BUNDLE;

        if (current > maxAllowed) {
            return {
                isValid: false,
                error: `Bundle has ${current} UserOps, maximum allowed is ${maxAllowed}`,
                maxAllowed,
                current
            };
        }

        return {
            isValid: true,
            maxAllowed,
            current
        };
    }

    /**
     * Set provider for real-time gas price calculations
     */
    setProvider(provider: ethers.JsonRpcProvider): void {
        this.provider = provider;
    }

    /**
     * Get all Sonic and EntryPoint constants
     */
    getConfig() {
        return {
            // Sonic constants
            sonicMinTotal: "55000000000", // 55 gwei in wei
            recommendedPriorityFee: "2000000000", // 2 gwei
            bufferPercent: 10,

            // EntryPoint constants
            innerGasOverhead: ENTRYPOINT_CONSTANTS.INNER_GAS_OVERHEAD.toString(),
            penaltyGasThreshold: ENTRYPOINT_CONSTANTS.PENALTY_GAS_THRESHOLD.toString(),

            // Gas limits
            maxBundleGas: ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS.toString(),
            maxOpsPerBundle: ENTRYPOINT_CONSTANTS.MAX_OPS_PER_BUNDLE,

            // Chain info
            sonicChainId: ENTRYPOINT_CONSTANTS.SONIC_CHAIN_ID.toString(),

            // Deployment gas estimates
            deploymentGas: {
                accountCreation: "2000000", // 2M gas
                factoryCall: "500000",      // 0.5M gas
                totalEstimate: "2500000"    // 2.5M gas
            },

            // Regular operation gas estimates
            regularOpGas: {
                simpleTransfer: "21000",    // 21K gas
                erc20Transfer: "65000",     // 65K gas
                contractInteraction: "100000", // 100K gas
                maxBundleGas: ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS.toString()
            }
        };
    }
}

// Export singleton instance
export const sonicGas = new SonicGasCalculator();