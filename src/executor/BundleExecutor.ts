// src/executor/BundleExecutor.ts - COMPLETE FIXED v0.8.28
import { ethers } from 'ethers';
import {
    UserOperation,
    ENTRYPOINT_CONSTANTS,
    calculateBundleGas,
    calculateEffectiveGasPrice,
    calculateRequiredPrefund
} from '../types/index';
import { BlockchainService } from '../blockchain/BlockchainService';
import { DatabaseManager } from '../database/DatabaseManager';
import { MempoolManager } from '../mempool/MempoolManager';
import { SonicGasCalculator } from '../gas/SonicGasCalculator';

export class BundleExecutor {
    private blockchainService: BlockchainService;
    private db: DatabaseManager;
    private mempool: MempoolManager;
    private beneficiary: string;
    private isExecuting: boolean = false;
    private executionInterval: NodeJS.Timeout | null = null;
    private bundlingMode: 'auto' | 'manual' = 'manual';
    private lastBundleTime: number = 0;
    private totalBundles: number = 0;
    private successfulBundles: number = 0;
    private consecutiveFailures: number = 0;
    private sonicGas: SonicGasCalculator;
    private maxBundleSize: number;

    constructor(
        blockchainService: BlockchainService,
        databaseManager: DatabaseManager,
        mempoolManager: MempoolManager,
        beneficiary: string
    ) {
        this.blockchainService = blockchainService;
        this.db = databaseManager;
        this.mempool = mempoolManager;
        this.beneficiary = beneficiary;
        this.sonicGas = blockchainService.getSonicGasCalculator();
        this.maxBundleSize = ENTRYPOINT_CONSTANTS.MAX_OPS_PER_BUNDLE;
    }

    async createBundle(): Promise<{
        userOps: UserOperation[];
        userOpHashes: string[];
        totalGas: bigint;
        needsPenaltyBuffer: boolean;
    }> {
        const allUserOps = this.mempool.getAll();

        if (allUserOps.length === 0) {
            throw new Error('No UserOperations in mempool');
        }

        // Sort by effective gas price (descending) for optimal revenue
        const sortedUserOps = await this.sortUserOpsByProfitability(allUserOps);

        // Take optimal number of UserOperations (respect gas limits)
        const optimalBundle = this.selectOptimalBundle(sortedUserOps);

        if (optimalBundle.length === 0) {
            throw new Error('No valid UserOperations for bundling after optimization');
        }

        // Get hashes for all UserOperations
        const userOpHashes: string[] = [];
        for (const userOp of optimalBundle) {
            try {
                const hash = await this.blockchainService.getUserOpHash(userOp);
                userOpHashes.push(hash);
            } catch (error) {
                console.error('Failed to get hash for UserOperation:', error);
                continue;
            }
        }

        // Calculate bundle gas using EntryPoint v0.8.28 rules
        const bundleGas = calculateBundleGas(optimalBundle);

        console.log(`📦 Created bundle with ${optimalBundle.length} UserOperations:`);
        console.log(`   Total gas: ${bundleGas.totalGas}`);
        console.log(`   Needs penalty buffer: ${bundleGas.needsPenaltyBuffer}`);
        console.log(`   Is within limit: ${bundleGas.isWithinLimit ? '✅ YES' : '❌ NO'}`);

        return {
            userOps: optimalBundle,
            userOpHashes,
            totalGas: bundleGas.totalGas,
            needsPenaltyBuffer: bundleGas.needsPenaltyBuffer
        };
    }

    private async sortUserOpsByProfitability(userOps: UserOperation[]): Promise<UserOperation[]> {
        const opsWithProfitability = await Promise.all(
            userOps.map(async (op) => {
                try {
                    // Get effective gas price (EntryPoint formula)
                    const baseFee = await this.blockchainService.getCurrentBaseFee();
                    const maxFeePerGas = BigInt(op.maxFeePerGas);
                    const maxPriorityFeePerGas = BigInt(op.maxPriorityFeePerGas);

                    // EntryPoint formula: min(maxFeePerGas, maxPriorityFeePerGas + baseFee)
                    const priorityPlusBase = maxPriorityFeePerGas + baseFee;
                    const effectiveGasPrice = maxFeePerGas < priorityPlusBase ? maxFeePerGas : priorityPlusBase;

                    // Calculate potential revenue (gas used * gas price)
                    const callGas = BigInt(op.callGasLimit);
                    const verificationGas = BigInt(op.verificationGasLimit);
                    const preVerificationGas = BigInt(op.preVerificationGas);
                    const estimatedGas = callGas + verificationGas + preVerificationGas;

                    // ✅ CORRECT: Apply 10% penalty AFTER execution for unused gas > threshold
                    let penalty = 0n;
                    if (estimatedGas > ENTRYPOINT_CONSTANTS.PENALTY_GAS_THRESHOLD) {
                        penalty = (estimatedGas * ENTRYPOINT_CONSTANTS.UNUSED_GAS_PENALTY_PERCENT) / 100n;
                    }

                    const potentialRevenue = (estimatedGas - penalty) * effectiveGasPrice;

                    return { op, effectiveGasPrice, potentialRevenue };
                } catch (error) {
                    console.error('Failed to calculate profitability for op:', op.sender, error);
                    return { op, effectiveGasPrice: 0n, potentialRevenue: 0n };
                }
            })
        );

        // Sort by potential revenue (descending)
        return opsWithProfitability
            .sort((a, b) => {
                if (b.potentialRevenue > a.potentialRevenue) return 1;
                if (b.potentialRevenue < a.potentialRevenue) return -1;
                return 0;
            })
            .map(item => item.op);
    }

    private selectOptimalBundle(sortedUserOps: UserOperation[]): UserOperation[] {
        const selectedOps: UserOperation[] = [];
        let remainingGas = ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS;

        for (const userOp of sortedUserOps) {
            // Check if adding this op would exceed bundle size limit
            if (selectedOps.length >= this.maxBundleSize) {
                console.log(`⚠️ Reached maximum bundle size: ${this.maxBundleSize}`);
                break;
            }

            // Calculate gas for this op using EntryPoint v0.8.28 rules
            const callGas = BigInt(userOp.callGasLimit);
            const verificationGas = BigInt(userOp.verificationGasLimit);
            const preVerificationGas = BigInt(userOp.preVerificationGas);

            // EntryPoint's 63/64 rule: need enough gas for inner execution
            let postOpGas = 0n;
            if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
                postOpGas = BigInt(userOp.paymasterPostOpGasLimit || ENTRYPOINT_CONSTANTS.PAYMASTER_POST_OP_GAS_LIMIT.toString());
            }

            const innerRequired = callGas + postOpGas + ENTRYPOINT_CONSTANTS.INNER_GAS_OVERHEAD;
            const entryPointOverhead = (innerRequired * 64n) / 63n;

            // Total gas for this UserOperation
            const totalOpGas = verificationGas + preVerificationGas + entryPointOverhead;

            // Check if adding this op would exceed gas limit
            if (totalOpGas <= remainingGas) {
                selectedOps.push(userOp);
                remainingGas -= totalOpGas;

                console.log(`   + Added ${userOp.sender}: ${totalOpGas} gas, remaining: ${remainingGas}`);
            } else {
                console.log(`⚠️ Skipping op ${userOp.sender}: would exceed gas limit (needs ${totalOpGas}, has ${remainingGas})`);
                break;
            }
        }

        return selectedOps;
    }

    async executeBundle(): Promise<{
        success: boolean;
        bundleHash?: string;
        txHash?: string;
        error?: string;
        errorCode?: string;
        gasUsed?: bigint;
        gasCost?: bigint;
        profit?: bigint;
        userOpHashes?: string[];
        beforeExecutionFound?: boolean;
    }> {
        if (this.isExecuting) {
            return {
                success: false,
                error: 'Another bundle execution is in progress',
                errorCode: 'EXECUTION_IN_PROGRESS'
            };
        }

        this.isExecuting = true;
        const startTime = Date.now();

        try {
            // Create bundle
            const bundle = await this.createBundle();
            if (bundle.userOps.length === 0) {
                return {
                    success: false,
                    error: 'No valid UserOperations for bundling',
                    errorCode: 'EMPTY_BUNDLE'
                };
            }

            console.log(`🚀 Executing bundle with ${bundle.userOps.length} UserOperations`);
            console.log(`   Estimated gas: ${bundle.totalGas}`);
            console.log(`   Penalty buffer needed: ${bundle.needsPenaltyBuffer}`);

            // Validate each UserOperation before execution
            console.log('\n🔍 Final validation before execution...');
            for (const [index, userOp] of bundle.userOps.entries()) {
                console.log(`${index + 1}. ${userOp.sender}`);
                console.log(`   Nonce: ${userOp.nonce}`);
                console.log(`   Gas: call=${userOp.callGasLimit}, verify=${userOp.verificationGasLimit}`);
                console.log(`   Max Fee: ${ethers.formatUnits(BigInt(userOp.maxFeePerGas), 'gwei')} gwei`);

                // Check if account already exists if initCode provided
                if (userOp.initCode && userOp.initCode !== '0x') {
                    const code = await this.blockchainService.getCode(userOp.sender);
                    if (code !== '0x') {
                        console.warn(`⚠️ Account ${userOp.sender} already exists, ignoring initCode`);
                        // Don't modify userOp directly - just log warning
                    }
                }
            }

            // Get gas prices for profit calculation
            const gasPriceInfo = await this.blockchainService.getSonicGasPrice();
            const bundlerMaxFeePerGas = BigInt(gasPriceInfo.maxFeePerGas);
            const bundlerMaxPriorityFeePerGas = BigInt(gasPriceInfo.maxPriorityFeePerGas);
            const baseFee = await this.blockchainService.getCurrentBaseFee();

            // Calculate bundler's effective gas price
            const priorityPlusBase = bundlerMaxPriorityFeePerGas + baseFee;
            const bundlerEffectiveGasPrice = bundlerMaxFeePerGas < priorityPlusBase ? bundlerMaxFeePerGas : priorityPlusBase;

            console.log('\n💰 Bundler Gas Price Analysis:');
            console.log(`   Max Fee: ${ethers.formatUnits(bundlerMaxFeePerGas, 'gwei')} gwei`);
            console.log(`   Priority: ${ethers.formatUnits(bundlerMaxPriorityFeePerGas, 'gwei')} gwei`);
            console.log(`   Base Fee: ${ethers.formatUnits(baseFee, 'gwei')} gwei`);
            console.log(`   Effective (Bundler): ${ethers.formatUnits(bundlerEffectiveGasPrice, 'gwei')} gwei`);

            // Calculate expected cost (bundler pays this)
            const expectedCost = bundle.totalGas * bundlerEffectiveGasPrice;

            // ✅ CORRECT: Calculate expected revenue (AFTER EntryPoint penalty)
            let expectedRevenue = 0n;

            for (const userOp of bundle.userOps) {
                const callGas = BigInt(userOp.callGasLimit);
                const verificationGas = BigInt(userOp.verificationGasLimit);
                const preVerificationGas = BigInt(userOp.preVerificationGas);
                const userOpGas = callGas + verificationGas + preVerificationGas;

                const userOpMaxFee = BigInt(userOp.maxFeePerGas);
                const userOpPriority = BigInt(userOp.maxPriorityFeePerGas);
                const userOpEffectivePrice = calculateEffectiveGasPrice(userOpMaxFee, userOpPriority, baseFee);

                // Apply 10% penalty for unused gas > threshold
                let userOpGasAfterPenalty = userOpGas;
                if (userOpGas > ENTRYPOINT_CONSTANTS.PENALTY_GAS_THRESHOLD) {
                    const penalty = (userOpGas * ENTRYPOINT_CONSTANTS.UNUSED_GAS_PENALTY_PERCENT) / 100n;
                    userOpGasAfterPenalty = userOpGas - penalty;
                }

                expectedRevenue += userOpGasAfterPenalty * userOpEffectivePrice;
            }

            const expectedProfit = expectedRevenue - expectedCost;
            console.log(`   Expected cost (bundler pays): ${ethers.formatEther(expectedCost)} ETH`);
            console.log(`   Expected revenue (from users, after penalty): ${ethers.formatEther(expectedRevenue)} ETH`);
            console.log(`   Expected profit: ${ethers.formatEther(expectedProfit)} ETH`);

            if (expectedProfit < 0n) {
                console.warn(`⚠️ Expected profit negative: ${ethers.formatEther(expectedProfit)} ETH`);
            }

            // Apply 63/64 rule + execution buffer
            const withSixtyThreeRule = this.sonicGas.applySixtyThreeSixtyFourRule(bundle.totalGas);
            const gasLimit = this.sonicGas.addExecutionBuffer(withSixtyThreeRule, 20);

            console.log(`\n⛽ Final Execution Details:`);
            console.log(`   Estimated gas: ${bundle.totalGas}`);
            console.log(`   After 63/64 rule: ${withSixtyThreeRule}`);
            console.log(`   Gas limit (with buffer): ${gasLimit}`);
            console.log(`   Bundler effective gas price: ${ethers.formatUnits(bundlerEffectiveGasPrice, 'gwei')} gwei`);
            console.log(`   Beneficiary: ${this.beneficiary}`);

            // Execute bundle
            console.log('\n🏃‍♂️ Sending bundle to EntryPoint...');
            const result = await this.blockchainService.handleOps(
                bundle.userOps,
                this.beneficiary,
                gasLimit
            );

            console.log(`✅ Bundle transaction submitted: ${result.txHash}`);
            console.log(`   Effective gas price: ${ethers.formatUnits(result.effectiveGasPrice, 'gwei')} gwei`);
            console.log(`   Max Fee: ${ethers.formatUnits(result.maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Max Priority: ${ethers.formatUnits(result.maxPriorityFeePerGas, 'gwei')} gwei`);

            // Save bundle to database (use first userOpHash as bundle identifier)
            const bundleIdentifier = bundle.userOpHashes[0];
            try {
                await this.db.saveBundle(
                    bundleIdentifier,
                    result.txHash,
                    bundle.userOpHashes
                );
                console.log(`✅ Bundle saved to database`);
            } catch (dbError: any) {
                console.error('❌ Failed to save bundle to database:', dbError.message);
            }

            // Mark UserOperations as submitted
            for (const userOpHash of bundle.userOpHashes) {
                await this.mempool.markAsSubmitted(userOpHash, result.txHash);
            }

            // Wait for transaction confirmation
            console.log('⏳ Waiting for transaction confirmation...');
            const receipt = await this.blockchainService.waitForTransaction(result.txHash, 180000);

            if (receipt && receipt.status === 1) {
                // Successful execution
                const gasUsed = receipt.gasUsed || 0n;
                const actualGasPrice = receipt.gasPrice || (receipt as any).effectiveGasPrice || bundlerEffectiveGasPrice;
                const actualCost = gasUsed * actualGasPrice;

                // ✅ Check for BeforeExecution event (NEW in v0.8.28)
                let beforeExecutionFound = false;
                if (receipt.logs) {
                    const entryPointInterface = new ethers.Interface([
                        'event BeforeExecution()',
                        'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)'
                    ]);

                    for (const log of receipt.logs) {
                        try {
                            const parsed = entryPointInterface.parseLog(log);
                            if (parsed?.name === 'BeforeExecution') {
                                beforeExecutionFound = true;
                                console.log(`✅ BeforeExecution event found (EntryPoint v0.8.28)`);
                                break;
                            }
                        } catch {
                            // Not an EntryPoint event
                        }
                    }
                }

                // Calculate actual profit (AFTER EntryPoint penalty)
                let actualRevenue = 0n;
                for (const userOp of bundle.userOps) {
                    const callGas = BigInt(userOp.callGasLimit);
                    const verificationGas = BigInt(userOp.verificationGasLimit);
                    const preVerificationGas = BigInt(userOp.preVerificationGas);
                    const userOpGas = callGas + verificationGas + preVerificationGas;

                    const userOpMaxFee = BigInt(userOp.maxFeePerGas);
                    const userOpPriority = BigInt(userOp.maxPriorityFeePerGas);
                    const userOpEffectivePrice = calculateEffectiveGasPrice(userOpMaxFee, userOpPriority, baseFee);

                    // Apply 10% penalty for unused gas > threshold
                    let userOpGasAfterPenalty = userOpGas;
                    if (userOpGas > ENTRYPOINT_CONSTANTS.PENALTY_GAS_THRESHOLD) {
                        const penalty = (userOpGas * ENTRYPOINT_CONSTANTS.UNUSED_GAS_PENALTY_PERCENT) / 100n;
                        userOpGasAfterPenalty = userOpGas - penalty;
                    }

                    actualRevenue += userOpGasAfterPenalty * userOpEffectivePrice;
                }

                const actualProfit = actualRevenue - actualCost;

                // Update database
                await this.db.updateBundleStatus(
                    bundleIdentifier,
                    'confirmed',
                    receipt.blockNumber,
                    gasUsed.toString(),
                    actualCost.toString(),
                    beforeExecutionFound
                );

                for (const userOpHash of bundle.userOpHashes) {
                    await this.mempool.markAsConfirmed(
                        userOpHash,
                        gasUsed.toString(),
                        actualCost.toString()
                    );
                }

                console.log(`✅ Transaction confirmed in block: ${receipt.blockNumber}`);
                console.log(`   Status: Success ✅`);
                console.log(`   Gas used: ${gasUsed}`);
                console.log(`   Actual cost: ${ethers.formatEther(actualCost)} ETH`);
                console.log(`   Actual revenue (after penalty): ${ethers.formatEther(actualRevenue)} ETH`);
                console.log(`   Actual profit: ${ethers.formatEther(actualProfit)} ETH`);
                console.log(`   BeforeExecution event: ${beforeExecutionFound ? '✅ FOUND' : '❌ NOT FOUND'}`);

                // Check account deployments
                for (const userOp of bundle.userOps) {
                    if (userOp.initCode && userOp.initCode !== '0x') {
                        try {
                            const accountCode = await this.blockchainService.getCode(userOp.sender);
                            console.log(`   Account ${userOp.sender} deployed: ${accountCode !== '0x' ? '✅ YES' : '❌ NO'}`);
                        } catch (error) {
                            console.log(`   Account ${userOp.sender} deployment check failed:`, error);
                        }
                    }
                }

                this.consecutiveFailures = 0;
                this.successfulBundles++;
                this.lastBundleTime = Date.now();

                return {
                    success: true,
                    bundleHash: bundleIdentifier,
                    txHash: result.txHash,
                    gasUsed,
                    gasCost: actualCost,
                    profit: actualProfit,
                    userOpHashes: bundle.userOpHashes,
                    beforeExecutionFound
                };

            } else {
                // Failed execution
                console.error(`❌ Transaction failed`);
                console.error(`   Block: ${receipt?.blockNumber || 'unknown'}`);
                console.error(`   Gas used: ${receipt?.gasUsed || 'unknown'}`);

                // Try to get revert reason
                let revertReason = 'Unknown';
                if (receipt) {
                    revertReason = await this.decodeTransactionRevertReason(result.txHash, receipt);
                }

                console.error(`   Revert reason: ${revertReason}`);

                const gasUsed = receipt?.gasUsed || 0n;
                const actualGasPrice = receipt?.gasPrice || bundlerEffectiveGasPrice;

                // Update database
                await this.db.updateBundleStatus(
                    bundleIdentifier,
                    'failed',
                    receipt?.blockNumber,
                    receipt?.gasUsed?.toString(),
                    receipt ? ethers.formatEther(gasUsed * actualGasPrice) : undefined
                );

                for (const userOpHash of bundle.userOpHashes) {
                    await this.mempool.markAsFailed(userOpHash, revertReason);
                }

                this.consecutiveFailures++;

                return {
                    success: false,
                    bundleHash: bundleIdentifier,
                    txHash: result.txHash,
                    error: `Transaction reverted: ${revertReason}`,
                    errorCode: 'EXECUTION_REVERTED'
                };
            }

        } catch (error: any) {
            console.error('❌ Bundle execution failed:', error.message);

            // Extract EntryPoint error code if present
            let errorCode = 'EXECUTION_ERROR';
            let errorDetails = error.message;

            if (error.message?.includes('AA')) {
                const match = error.message.match(/AA\d+/);
                if (match) {
                    errorCode = match[0];
                }
            }

            if (error.message?.includes('INNER_OUT_OF_GAS')) {
                errorCode = 'INNER_OUT_OF_GAS';
                errorDetails = 'EntryPoint 63/64 gas rule failed - increase gas limits';
            }

            if (error.message?.includes('INNER_REVERT_LOW_PREFUND')) {
                errorCode = 'INNER_REVERT_LOW_PREFUND';
                errorDetails = 'Prefund too low for gas costs - increase deposit';
            }

            console.error('Stack trace:', error.stack);

            if (error.info?.error?.data) {
                console.error('Raw error data:', error.info.error.data);
                const decoded = await this.decodeRevertReason(error.info.error.data);
                console.error(`Decoded error: ${decoded}`);
                errorDetails += ` | ${decoded}`;
            }

            this.consecutiveFailures++;

            return {
                success: false,
                error: errorDetails,
                errorCode
            };
        } finally {
            this.isExecuting = false;
            this.totalBundles++;

            const duration = Date.now() - startTime;
            console.log(`⏱️ Bundle execution completed in ${duration}ms`);
        }
    }

    private async decodeRevertReason(errorData: string): Promise<string> {
        try {
            // Check for EntryPoint special revert codes
            if (errorData === '0x' + 'deaddead'.padStart(64, '0')) {
                return 'INNER_OUT_OF_GAS - EntryPoint 63/64 rule failed';
            }
            if (errorData === '0x' + 'deadaa51'.padStart(64, '0')) {
                return 'INNER_REVERT_LOW_PREFUND - Prefund too low';
            }

            // Try to decode as EntryPoint error
            const errorSignatures = [
                'error FailedOp(uint256,string)',
                'error FailedOpWithRevert(uint256,string,bytes)',
                'error SignatureValidationFailed(address)',
                'error PostOpReverted(bytes)'
            ];

            for (const sig of errorSignatures) {
                try {
                    const iface = new ethers.Interface([sig]);
                    const decoded = iface.parseError(errorData);
                    if (decoded) {
                        if (decoded.name === 'FailedOp') {
                            return `FailedOp: ${decoded.args[1]}`;
                        }
                        return decoded.name;
                    }
                } catch {
                    // Try next signature
                }
            }

            // Try to decode as string
            if (errorData.length >= 138) {
                try {
                    const hexString = '0x' + errorData.slice(138);
                    const decoded = ethers.toUtf8String(hexString).replace(/\0/g, '');
                    if (decoded.trim()) return decoded;
                } catch {
                    // Not a string
                }
            }

            return `Hex data: ${errorData.substring(0, 100)}...`;
        } catch {
            return `Could not decode: ${errorData.substring(0, 50)}...`;
        }
    }

    private async decodeTransactionRevertReason(txHash: string, receipt: any): Promise<string> {
        try {
            const provider = this.blockchainService.getProvider();

            // Check logs for EntryPoint events
            if (receipt.logs && receipt.logs.length > 0) {
                const entryPointInterface = new ethers.Interface([
                    'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)',
                    'event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
                    'event PostOpReverted(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)',
                    'event UserOperationPrefundTooLow(bytes32 indexed userOpHash, address indexed sender, uint256 nonce)'
                ]);

                for (const log of receipt.logs) {
                    try {
                        const parsed = entryPointInterface.parseLog(log);
                        if (parsed && (parsed.name === 'UserOperationRevertReason' || parsed.name === 'PostOpReverted')) {
                            const revertBytes = parsed.args.revertReason;
                            try {
                                return ethers.toUtf8String(revertBytes).replace(/\0/g, '');
                            } catch {
                                return `Bytes revert: ${revertBytes}`;
                            }
                        }
                    } catch {
                        // Not an EntryPoint event
                    }
                }
            }

            return 'No revert reason found in logs';
        } catch (error: any) {
            return `Error decoding revert: ${error.message}`;
        }
    }

    startAutoExecution(intervalMs: number = 30000): void {
        if (this.executionInterval) {
            clearInterval(this.executionInterval);
        }

        this.executionInterval = setInterval(async () => {
            const pendingCount = this.mempool.getPendingCount();

            if (pendingCount > 0) {
                console.log(`\n${'='.repeat(60)}`);
                console.log(`🔄 Auto-executing bundle (${pendingCount} pending UserOperations)`);
                console.log(`${'='.repeat(60)}`);

                try {
                    const result = await this.executeBundle();

                    if (result.success) {
                        console.log(`✅ Auto-execution successful!`);
                        console.log(`   Bundle Hash: ${result.bundleHash}`);
                        console.log(`   TX Hash: ${result.txHash}`);
                        console.log(`   Profit: ${result.profit ? ethers.formatEther(result.profit) : '0'} ETH`);
                        this.consecutiveFailures = 0;
                    } else {
                        console.error(`❌ Auto-execution failed: ${result.error}`);
                        this.consecutiveFailures++;

                        if (this.consecutiveFailures >= 3) {
                            console.log('⚠️ Multiple consecutive failures, increasing interval');
                            this.stopAutoExecution();
                            const newInterval = Math.min(intervalMs * 2, 300000);
                            this.startAutoExecution(newInterval);
                        }
                    }
                } catch (error) {
                    console.error('❌ Auto-execution error:', error);
                    this.consecutiveFailures++;
                }
            }
        }, intervalMs);

        console.log(`✅ Auto-execution started with interval ${intervalMs}ms`);
        this.bundlingMode = 'auto';
    }

    stopAutoExecution(): void {
        if (this.executionInterval) {
            clearInterval(this.executionInterval);
            this.executionInterval = null;
            console.log('Auto-execution stopped');
        }
        this.bundlingMode = 'manual';
    }

    getExecutionStatus(): {
        isExecuting: boolean;
        pendingCount: number;
        consecutiveFailures: number;
        lastBundleTime: number;
        totalBundles: number;
        successfulBundles: number;
        successRate: number;
    } {
        const successRate = this.totalBundles > 0
            ? (this.successfulBundles / this.totalBundles) * 100
            : 0;

        return {
            isExecuting: this.isExecuting,
            pendingCount: this.mempool.getPendingCount(),
            consecutiveFailures: this.consecutiveFailures,
            lastBundleTime: this.lastBundleTime,
            totalBundles: this.totalBundles,
            successfulBundles: this.successfulBundles,
            successRate
        };
    }

    async manualExecute(): Promise<{
        success: boolean;
        message: string;
        details?: any;
    }> {
        const pendingCount = this.mempool.getPendingCount();

        if (pendingCount === 0) {
            return {
                success: false,
                message: 'No pending UserOperations to execute'
            };
        }

        console.log(`🔄 Manual bundle execution triggered (${pendingCount} pending)`);

        try {
            const result = await this.executeBundle();

            if (result.success) {
                return {
                    success: true,
                    message: 'Bundle executed successfully',
                    details: {
                        bundleHash: result.bundleHash,
                        txHash: result.txHash,
                        gasUsed: result.gasUsed,
                        gasCost: result.gasCost,
                        profit: result.profit,
                        beforeExecutionFound: result.beforeExecutionFound
                    }
                };
            } else {
                return {
                    success: false,
                    message: `Bundle execution failed: ${result.error}`,
                    details: result
                };
            }
        } catch (error: any) {
            return {
                success: false,
                message: `Manual execution error: ${error.message}`
            };
        }
    }

    setBundlingMode(mode: 'auto' | 'manual'): void {
        this.bundlingMode = mode;
        console.log(`🔧 Bundling mode set to: ${mode}`);

        if (mode === 'auto') {
            this.startAutoExecution();
        } else {
            this.stopAutoExecution();
        }
    }

    getBundlingMode(): string {
        return this.bundlingMode;
    }

    getMaxBundleSize(): number {
        return this.maxBundleSize;
    }

    getBundleGasLimit(): bigint {
        return ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS;
    }
}