// src/rpc/methods/eth_sendUserOperation.ts
import { ethers } from 'ethers';
import {
    UserOperation,
    packUserOp,
    validateUserOp,
    ENTRYPOINT_CONSTANTS,
    parsePaymasterData
} from '../../types/index';
import { UserOperationValidator } from '../../validation/UserOperationValidator';
import { MempoolManager } from '../../mempool/MempoolManager';
import { MetricsCollector } from '../../monitoring/MetricsCollector';

export class SendUserOperationMethod {
    constructor(
        private validator: UserOperationValidator,
        private mempool: MempoolManager,
        private metrics: MetricsCollector,
        private entryPointAddress: string,
        private chainId: number
    ) {}

    async execute(params: any[]): Promise<string> {
        console.log('\n🚀 eth_sendUserOperation called');

        // ✅ CORRECT: Handle [userOp, entryPoint] OR [userOp, entryPoint, chainId]
        if (params.length < 2) {
            throw {
                code: -32602,
                message: 'Invalid params: expected [userOp, entryPoint] or [userOp, entryPoint, chainId]'
            };
        }

        const [userOp, entryPoint, clientChainId] = params;

        console.log('📥 Received UserOperation from client:');
        console.log('   Sender:', userOp.sender);
        console.log('   Nonce:', userOp.nonce);
        console.log('   EntryPoint:', entryPoint);
        console.log('   Client ChainId:', clientChainId || 'not provided');

        // Validate entry point matches
        if (entryPoint.toLowerCase() !== this.entryPointAddress.toLowerCase()) {
            throw {
                code: -32602,
                message: `Unsupported entry point. Expected: ${this.entryPointAddress}, Got: ${entryPoint}`
            };
        }

        // Validate chainId if provided
        if (clientChainId && BigInt(clientChainId) !== BigInt(this.chainId)) {
            throw {
                code: -32602,
                message: `Wrong chain. Expected: ${this.chainId}, Got: ${clientChainId}`
            };
        }

        // ✅ NEW: Check if client is sending packed or unpacked format
        const hasPackedFields = this.checkForPackedFields(userOp);
        console.log('🔍 Client format:', hasPackedFields ? 'Packed (modern)' : 'Unpacked (legacy)');

        // Format and validate UserOperation
        console.log('🔧 Formatting UserOperation...');
        const formattedUserOp = this.formatUserOp(userOp);

        // ✅ NEW: Validate packed fields if present
        if (hasPackedFields) {
            const packedValidation = this.validatePackedFields(formattedUserOp);
            if (!packedValidation.isValid) {
                throw {
                    code: -32602,
                    message: `Invalid packed fields: ${packedValidation.errors.join(', ')}`,
                    data: { errors: packedValidation.errors }
                };
            }
        }

        // Basic validation
        const basicValidation = validateUserOp(formattedUserOp, BigInt(this.chainId));
        if (!basicValidation.isValid) {
            throw {
                code: -32602,
                message: `Invalid UserOperation: ${basicValidation.errors.join(', ')}`,
                data: {
                    errors: basicValidation.errors,
                    warnings: basicValidation.warnings
                }
            };
        }

        if (basicValidation.warnings.length > 0) {
            console.log('⚠️ Validation warnings:', basicValidation.warnings);
        }

        // ✅ NEW: Record format type in metrics
        this.metrics.recordUserOpReceived(formattedUserOp, hasPackedFields ? 'packed' : 'unpacked');

        // Warn about v0.8.28 changes
        console.log('\n⚠️ EntryPoint v0.8.28 Warnings:');
        console.log('   • simulateValidation REMOVED - using offline validation');
        console.log('   • BeforeExecution event NEW - check bundle receipts');
        console.log('   • 10% penalty for unused gas > 40K');
        console.log('   • 63/64 rule for gas limits');

        // Validate UserOperation with EntryPoint
        console.log('\n🔍 Validating UserOperation with EntryPoint v0.8.28...');
        const validationResult = await this.validator.validate(formattedUserOp);

        if (!validationResult.isValid) {
            this.metrics.recordUserOpValidation('failed', validationResult.errorCode || 'rejected');

            // Map error code to RPC error
            const rpcError = this.mapToRpcError(
                validationResult.errorCode,
                validationResult.error
            );

            throw rpcError;
        }

        // Add to mempool
        const userOpHash = validationResult.userOpHash!;
        await this.mempool.addUserOperation(formattedUserOp, userOpHash, this.entryPointAddress);

        this.metrics.recordUserOpValidation('success');

        console.log(`✅ UserOperation validated and added to mempool`);
        console.log(`   UserOp Hash: ${userOpHash}`);
        console.log(`   Required Prefund: ${validationResult.requiredPrefund ? ethers.formatEther(validationResult.requiredPrefund) : '0'} ETH`);
        console.log(`   Effective Gas Price: ${validationResult.effectiveGasPrice ? ethers.formatUnits(validationResult.effectiveGasPrice, 'gwei') : '0'} gwei`);
        console.log(`   BeforeExecution event: Will be emitted in bundle`);

        // Show packed format for debugging
        console.log('\n🔧 DEBUG - Packed format (EntryPoint v0.8.28):');
        try {
            const packed = packUserOp(formattedUserOp);
            console.log(`   accountGasLimits: ${packed.accountGasLimits}`);
            console.log(`     → verificationGasLimit: ${ethers.getBigInt(packed.accountGasLimits) >> 128n}`);
            console.log(`     → callGasLimit: ${ethers.getBigInt(packed.accountGasLimits) & ((1n << 128n) - 1n)}`);
            console.log(`   gasFees: ${packed.gasFees}`);
            console.log(`     → maxPriorityFeePerGas: ${ethers.getBigInt(packed.gasFees) >> 128n}`);
            console.log(`     → maxFeePerGas: ${ethers.getBigInt(packed.gasFees) & ((1n << 128n) - 1n)}`);
            console.log(`   paymasterAndData: ${packed.paymasterAndData.substring(0, 80)}...`);

            if (packed.paymasterAndData !== '0x' && packed.paymasterAndData.length >= 72) {
                try {
                    const paymasterData = parsePaymasterData(packed.paymasterAndData);
                    console.log(`     → paymaster: ${paymasterData.address}`);
                    console.log(`     → verificationGasLimit: ${paymasterData.verificationGasLimit}`);
                    console.log(`     → postOpGasLimit: ${paymasterData.postOpGasLimit}`);
                } catch {
                    // Ignore parsing errors
                }
            }
        } catch (error: any) {
            console.log('   Could not pack UserOperation for debugging:', error.message);
        }

        return userOpHash;
    }

    async estimateGas(params: any[]): Promise<any> {
        // ✅ CORRECT: Handle [userOp, entryPoint] OR [userOp, entryPoint, chainId]
        if (params.length < 2) {
            throw {
                code: -32602,
                message: 'Invalid params: expected [userOp, entryPoint] or [userOp, entryPoint, chainId]'
            };
        }

        const [userOp, entryPoint] = params;

        if (entryPoint.toLowerCase() !== this.entryPointAddress.toLowerCase()) {
            throw {
                code: -32602,
                message: `Unsupported entry point. Expected: ${this.entryPointAddress}`
            };
        }

        console.log('⛽ Estimating gas for UserOperation...');

        const formattedUserOp = this.formatUserOp(userOp);
        const gasEstimate = await this.validator.estimateGas(formattedUserOp);

        console.log('✅ Gas estimate complete:');
        console.log(`   Call Gas Limit: ${gasEstimate.callGasLimit}`);
        console.log(`   Verification Gas Limit: ${gasEstimate.verificationGasLimit}`);
        console.log(`   PreVerification Gas: ${gasEstimate.preVerificationGas}`);
        if (gasEstimate.paymasterVerificationGasLimit) {
            console.log(`   Paymaster Verification Gas: ${gasEstimate.paymasterVerificationGasLimit}`);
            console.log(`   Paymaster PostOp Gas: ${gasEstimate.paymasterPostOpGasLimit}`);
        }
        console.log(`   Total Estimate: ${gasEstimate.totalEstimate}`);
        console.log(`   Note: ${gasEstimate.note}`);
        console.log(`   ⚠️ Includes v0.8.28 overhead (63/64 rule + 10% penalty)`);

        // Return in RPC format
        return {
            preVerificationGas: gasEstimate.preVerificationGas,
            verificationGasLimit: gasEstimate.verificationGasLimit,
            callGasLimit: gasEstimate.callGasLimit,
            paymasterVerificationGasLimit: gasEstimate.paymasterVerificationGasLimit || '0x0',
            paymasterPostOpGasLimit: gasEstimate.paymasterPostOpGasLimit || '0x0'
        };
    }

    /**
     * ✅ NEW: Check if client is sending packed fields
     */
    private checkForPackedFields(userOp: any): boolean {
        return !!(userOp.accountGasLimits || userOp.gasFees);
    }

    /**
     * ✅ NEW: Validate packed fields format
     */
    private validatePackedFields(userOp: UserOperation): {
        isValid: boolean;
        errors: string[];
    } {
        const errors: string[] = [];

        if (userOp.accountGasLimits) {
            try {
                const accountGasLimits = ethers.getBigInt(userOp.accountGasLimits);
                const verificationGasLimit = accountGasLimits >> 128n;
                const callGasLimit = accountGasLimits & ((1n << 128n) - 1n);

                if (verificationGasLimit >= (1n << 128n)) {
                    errors.push('verificationGasLimit too large in packed format');
                }
                if (callGasLimit >= (1n << 128n)) {
                    errors.push('callGasLimit too large in packed format');
                }
            } catch {
                errors.push('Invalid accountGasLimits format');
            }
        }

        if (userOp.gasFees) {
            try {
                const gasFees = ethers.getBigInt(userOp.gasFees);
                const maxPriorityFeePerGas = gasFees >> 128n;
                const maxFeePerGas = gasFees & ((1n << 128n) - 1n);

                if (maxPriorityFeePerGas >= (1n << 128n)) {
                    errors.push('maxPriorityFeePerGas too large in packed format');
                }
                if (maxFeePerGas >= (1n << 128n)) {
                    errors.push('maxFeePerGas too large in packed format');
                }
            } catch {
                errors.push('Invalid gasFees format');
            }
        }

        return {
            isValid: errors.length === 0,
            errors
        };
    }

    private formatUserOp(userOp: any): UserOperation {
        // Helper function to convert hex to decimal string
        const hexToDecimalString = (value: any): string => {
            if (value === undefined || value === null) {
                return '0';
            }

            try {
                if (typeof value === 'string') {
                    if (value.startsWith('0x')) {
                        return BigInt(value).toString();
                    }
                    // Check if it's already decimal
                    const decimal = BigInt(value);
                    return decimal.toString();
                } else if (typeof value === 'number' || typeof value === 'bigint') {
                    return BigInt(value).toString();
                }
            } catch (error) {
                console.warn(`Failed to convert value: ${value}, error: ${error}`);
            }

            return String(value || '0');
        };

        // Helper function to ensure valid hex
        const ensureHex = (value: any, defaultValue: string = '0x'): string => {
            if (!value) return defaultValue;
            if (typeof value === 'string' && value.startsWith('0x')) {
                return value;
            }
            return '0x';
        };

        // ✅ NEW: Preserve packed fields if provided
        const formatted: UserOperation = {
            sender: (userOp.sender || '').toLowerCase(),
            nonce: hexToDecimalString(userOp.nonce),
            initCode: ensureHex(userOp.initCode),
            callData: ensureHex(userOp.callData),
            callGasLimit: hexToDecimalString(userOp.callGasLimit),
            verificationGasLimit: hexToDecimalString(userOp.verificationGasLimit),
            preVerificationGas: hexToDecimalString(userOp.preVerificationGas),
            maxFeePerGas: hexToDecimalString(userOp.maxFeePerGas),
            maxPriorityFeePerGas: hexToDecimalString(userOp.maxPriorityFeePerGas),
            paymasterAndData: ensureHex(userOp.paymasterAndData),
            signature: ensureHex(userOp.signature, '0x' + '00'.repeat(65)),

            // ✅ NEW: Keep packed fields if provided
            accountGasLimits: ensureHex(userOp.accountGasLimits),
            gasFees: ensureHex(userOp.gasFees)
        };

        // Validate required fields
        if (!formatted.sender || !ethers.isAddress(formatted.sender)) {
            throw {
                code: -32602,
                message: `Invalid sender address: ${formatted.sender}`
            };
        }

        // ✅ NEW: Validate signature as bytes (not hex length)
        if (!formatted.signature || formatted.signature === '0x') {
            throw {
                code: -32602,
                message: 'Missing or invalid signature'
            };
        }

        // Check signature is proper bytes (not just hex string)
        try {
            const sigBytes = ethers.getBytes(formatted.signature);
            if (sigBytes.length < 65) {
                throw {
                    code: -32602,
                    message: `Signature too short: ${sigBytes.length} bytes, expected at least 65`
                };
            }
        } catch {
            throw {
                code: -32602,
                message: 'Invalid signature format'
            };
        }

        return formatted;
    }

    private mapToRpcError(errorCode?: string, errorMessage?: string): any {
        // Map EntryPoint v0.8.28 error codes to RPC error codes
        const errorMap: Record<string, { code: number; message: string; note?: string }> = {
            // Account errors (AA2x)
            'AA10': { code: -32500, message: 'Account already deployed' },
            'AA20': { code: -32500, message: 'Account not deployed' },
            'AA21': { code: -32501, message: 'Insufficient account deposit' },
            'AA22': { code: -32502, message: 'Validation expired or not due' },
            'AA23': { code: -32503, message: 'Account validation reverted' },
            'AA24': { code: -32504, message: 'Signature validation failed' },
            'AA25': { code: -32505, message: 'Invalid account nonce' },
            'AA26': { code: -32506, message: 'Exceeded verification gas limit' },

            // Paymaster errors (AA3x)
            'AA30': { code: -32510, message: 'Paymaster validation failed' },
            'AA31': { code: -32511, message: 'Paymaster deposit insufficient' },
            'AA32': { code: -32512, message: 'Paymaster validation expired or not due' },
            'AA33': { code: -32513, message: 'Paymaster validation reverted' },
            'AA34': { code: -32514, message: 'Paymaster signature invalid' },
            'AA36': { code: -32515, message: 'Exceeded paymaster verification gas' },

            // EntryPoint v0.8.28 specific errors
            'AA94': { code: -32520, message: 'Gas values overflow (max 120 bits)', note: 'v0.8.28 requirement' },
            'AA95': { code: -32521, message: 'Out of gas in EntryPoint (63/64 rule failed)', note: 'v0.8.28 63/64 rule' },
            'AA98': { code: -32522, message: 'Invalid paymaster' },
            'AA99': { code: -32523, message: 'Invalid initCode' },

            // Special revert codes
            'INNER_OUT_OF_GAS': { code: -32530, message: 'EntryPoint inner out of gas (63/64 rule)', note: 'v0.8.28 special revert' },
            'INNER_REVERT_LOW_PREFUND': { code: -32531, message: 'Prefund too low for gas costs', note: 'v0.8.28 special revert' },

            // Validation errors
            'INVALID_FORMAT': { code: -32602, message: 'Invalid UserOperation format' },
            'HASH_ERROR': { code: -32603, message: 'Failed to compute UserOperation hash' },
            'INVALID_GAS': { code: -32602, message: 'Invalid gas parameters' },
            'INSUFFICIENT_DEPOSIT': { code: -32501, message: 'Insufficient deposit' },
            'INVALID_NONCE': { code: -32505, message: 'Invalid nonce format' }
        };

        const rpcError = errorCode && errorMap[errorCode]
            ? errorMap[errorCode]
            : { code: -32603, message: errorMessage || 'Validation failed' };

        return {
            code: rpcError.code,
            message: rpcError.message,
            data: {
                entryPointErrorCode: errorCode,
                entryPointVersion: 'v0.8.28',
                chainId: this.chainId,
                note: rpcError.note
            }
        };
    }
}