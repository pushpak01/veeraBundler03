// src/blockchain/BlockchainService.ts - COMPLETE FIXED
import { ethers, Contract, Wallet, Interface } from 'ethers';
import {
    UserOperation,
    PackedUserOperation,
    packUserOp,
    unpackUserOp,
    ENTRYPOINT_CONSTANTS,
    ENTRYPOINT_ERROR_CODES,
    ValidationResult,
    calculateEffectiveGasPrice
} from '../types/index';
import { SonicGasCalculator } from '../gas/SonicGasCalculator';

// ✅ CORRECTED ENTRYPOINT v0.8.28 ABI (FIXED calldata and payable)
const ENTRY_POINT_ABI = [
    // Core functions
    "function handleOps(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] calldata ops, address payable beneficiary) external",

    // Aggregated ops
    "function handleAggregatedOps(tuple(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature)[] userOps, address aggregator, bytes signature)[] calldata opsPerAggregator, address payable beneficiary) external",

    "function getUserOpHash(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) calldata userOp) external view returns (bytes32)",

    // Nonce management
    "function getNonce(address sender, uint192 key) external view returns (uint256 nonce)",

    // Deposit management
    "function depositTo(address account) external payable",
    "function getDepositInfo(address account) external view returns (tuple(uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime) info)",
    "function balanceOf(address account) external view returns (uint256)",

    // Sender functions
    "function getSenderAddress(bytes calldata initCode) external",

    // Delegate call
    "function delegateAndRevert(address target, bytes calldata data) external",

    // Type hashes
    "function getPackedUserOpTypeHash() external pure returns (bytes32)",
    "function getDomainSeparatorV4() external view returns (bytes32)",

    // Sender creator
    "function senderCreator() external view returns (address)",

    // Events
    "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
    "event UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender, uint256 nonce, bytes revertReason)",
    "event UserOperationPrefundTooLow(bytes32 indexed userOpHash, address indexed sender, uint256 nonce)",
    "event Deposited(address indexed account, uint256 totalDeposit)",
    "event Withdrawn(address indexed account, address withdrawAddress, uint256 amount)",
    "event AccountDeployed(bytes32 indexed userOpHash, address indexed sender, address factory, address paymaster)",
    "event BeforeExecution()",
    "event SignatureAggregatorChanged(address indexed aggregator)"
];

// Error signatures for decoding
const ENTRYPOINT_ERROR_SIGNATURES = [
    'error FailedOp(uint256 opIndex, string reason)',
    'error FailedOpWithRevert(uint256 opIndex, string message, bytes revertData)',
    'error SignatureValidationFailed(address aggregator)',
    'error SenderAddressResult(address sender)',
    'error DelegateAndRevert(bool success, bytes ret)',
    'error PostOpReverted(bytes returnData)'
];

export class BlockchainService {
    private provider: ethers.JsonRpcProvider;
    private entryPointContract: Contract;
    private signer: Wallet;
    public chainId: number;
    private sonicGas: SonicGasCalculator;
    private entryPointAddress: string;
    private isSonicChain: boolean;

    constructor(
        rpcUrl: string,
        entryPointAddress: string,
        privateKey: string,
        chainId: number
    ) {
        this.provider = new ethers.JsonRpcProvider(rpcUrl);
        this.chainId = chainId;
        this.isSonicChain = this.chainId === 14601;
        this.entryPointAddress = entryPointAddress;

        console.log('🔥 BlockchainService Initializing...');
        console.log(`   Chain ID: ${this.chainId}`);
        console.log(`   Is Sonic: ${this.isSonicChain ? '✅ YES' : '❌ NO'}`);
        console.log(`   EntryPoint: ${entryPointAddress}`);
        console.log(`   EntryPoint Version: v0.8.28`);

        // Initialize EntryPoint contract
        this.entryPointContract = new Contract(
            entryPointAddress,
            ENTRY_POINT_ABI,
            this.provider
        );

        // Initialize Sonic Gas Calculator with provider
        this.sonicGas = new SonicGasCalculator(this.provider);

        // Initialize signer
        this.signer = new Wallet(privateKey, this.provider);

        console.log(`✅ BlockchainService initialized`);
        console.log(`   Bundler Address: ${this.signer.address}`);
        console.log(`   EntryPoint Version: v0.8.28 confirmed`);
    }

    /**
     * Get UserOp hash from EntryPoint
     */
    async getUserOpHash(userOp: UserOperation): Promise<string> {
        console.log(`🔗 Getting UserOp hash from EntryPoint v0.8.28...`);

        try {
            const packedUserOp = packUserOp(userOp);

            // Create CORRECT tuple for EntryPoint call (all strings)
            const userOpTuple = [
                packedUserOp.sender,                     // string
                ethers.toBeHex(packedUserOp.nonce, 32),  // string (hex)
                packedUserOp.initCode,                   // string
                packedUserOp.callData,                   // string
                packedUserOp.accountGasLimits,           // string
                ethers.toBeHex(packedUserOp.preVerificationGas, 32), // string
                packedUserOp.gasFees,                    // string
                packedUserOp.paymasterAndData,           // string
                packedUserOp.signature                   // string
            ];

            const userOpHash = await this.entryPointContract.getUserOpHash(userOpTuple);

            console.log(`✅ UserOp hash from EntryPoint: ${userOpHash}`);
            return userOpHash;

        } catch (error: any) {
            console.error('❌ Failed to get UserOp hash from EntryPoint:', error.message);
            throw new Error(`EntryPoint getUserOpHash failed: ${error.message}`);
        }
    }

    /**
     * Execute handleOps with proper EntryPoint v0.8.28 gas calculations
     */
    async handleOps(
        userOps: UserOperation[],
        beneficiary: string,
        gasLimit?: bigint
    ): Promise<{
        txHash: string;
        gasEstimate: bigint;
        effectiveGasPrice: bigint;
        maxFeePerGas: bigint;
        maxPriorityFeePerGas: bigint;
    }> {
        console.log(`🚀 Executing handleOps for ${userOps.length} UserOp(s)...`);

        const entryPointWithSigner = this.entryPointContract.connect(this.signer) as Contract;

        try {
            // Pack all UserOperations
            const packedUserOps = userOps.map(op => {
                const packed = packUserOp(op);
                return [
                    packed.sender,                           // string
                    ethers.toBeHex(packed.nonce, 32),        // string (hex) - FIXED
                    packed.initCode,                         // string
                    packed.callData,                         // string
                    packed.accountGasLimits,                 // string
                    ethers.toBeHex(packed.preVerificationGas, 32), // string - FIXED
                    packed.gasFees,                          // string
                    packed.paymasterAndData,                 // string
                    packed.signature                         // string
                ];
            });

            // Get current gas price for bundler's execution
            const gasPriceInfo = await this.sonicGas.calculateGasPrice();
            const maxFeePerGas = BigInt(gasPriceInfo.maxFeePerGas);
            const maxPriorityFeePerGas = BigInt(gasPriceInfo.maxPriorityFeePerGas);

            // Get current base fee for effective gas price calculation
            const block = await this.provider.getBlock('latest');
            const baseFee = block?.baseFeePerGas || 0n;
            const effectiveGasPrice = calculateEffectiveGasPrice(
                maxFeePerGas,
                maxPriorityFeePerGas,
                baseFee
            );

            console.log(`💰 Gas Prices for BUNDLER execution (EIP-1559):`);
            console.log(`   Max Fee Per Gas: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Max Priority Fee: ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')} gwei`);
            console.log(`   Base Fee: ${ethers.formatUnits(baseFee, 'gwei')} gwei`);
            console.log(`   Effective (Bundler): ${ethers.formatUnits(effectiveGasPrice, 'gwei')} gwei`);

            // Calculate bundle gas with EntryPoint rules
            const bundleGas = this.sonicGas.estimateBundleGas(userOps);
            let finalGasLimit: bigint;

            if (gasLimit) {
                finalGasLimit = gasLimit;
            } else {
                // Apply 63/64 rule: EntryPoint needs 64/63 of inner gas
                const estimatedGas = BigInt(bundleGas.totalGas);
                finalGasLimit = this.sonicGas.applySixtyThreeSixtyFourRule(estimatedGas);
                // Add 20% buffer on top
                finalGasLimit = this.sonicGas.addExecutionBuffer(finalGasLimit, 20);
            }

            console.log(`⛽ Gas Limits:`);
            console.log(`   Estimated: ${bundleGas.totalGas}`);
            console.log(`   After 63/64 rule: ${finalGasLimit}`);
            console.log(`   Within limit: ${bundleGas.isWithinLimit ? '✅ YES' : '❌ NO'}`);
            console.log(`   Needs penalty buffer: ${bundleGas.needsPenaltyBuffer ? '✅ YES' : '❌ NO'}`);

            if (!bundleGas.isWithinLimit) {
                throw new Error(`Bundle gas ${bundleGas.totalGas} exceeds maximum ${ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS}`);
            }

            console.log(`📦 Bundle Info:`);
            console.log(`   UserOps: ${userOps.length}`);
            console.log(`   Has initCode: ${userOps.some(op => op.initCode && op.initCode !== '0x') ? '✅ YES' : '❌ NO'}`);
            console.log(`   Has paymaster: ${userOps.some(op => op.paymasterAndData && op.paymasterAndData !== '0x') ? '✅ YES' : '❌ NO'}`);

            // ✅ FIXED: Execute handleOps WITH EIP-1559 gas prices
            console.log('🏃‍♂️ Sending transaction to EntryPoint (EIP-1559)...');

            const tx = await entryPointWithSigner.handleOps(
                packedUserOps,
                beneficiary,
                {
                    gasLimit: finalGasLimit,
                    maxFeePerGas: maxFeePerGas,                // ✅ REQUIRED for Sonic EIP-1559
                    maxPriorityFeePerGas: maxPriorityFeePerGas, // ✅ REQUIRED for Sonic EIP-1559
                    type: 2                                     // ✅ REQUIRED for EIP-1559
                }
            );

            console.log(`✅ Transaction sent: ${tx.hash}`);
            console.log(`   Nonce: ${tx.nonce}`);
            console.log(`   Gas Limit: ${finalGasLimit}`);
            console.log(`   Type: ${tx.type} (${tx.type === 2 ? 'EIP-1559 ✅' : 'Legacy ❌'})`);
            console.log(`   Max Fee: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Max Priority: ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')} gwei`);

            return {
                txHash: tx.hash,
                gasEstimate: BigInt(bundleGas.totalGas),
                effectiveGasPrice,
                maxFeePerGas,
                maxPriorityFeePerGas
            };

        } catch (error: any) {
            console.error('❌ handleOps failed:', this.extractErrorDetails(error));

            // Decode EntryPoint error if present
            if (error.data) {
                const decoded = this.decodeEntryPointErrorFromData(error.data);
                if (decoded) {
                    console.error(`🔍 Decoded EntryPoint error: ${decoded.name}`);
                    console.error(`   Args:`, decoded.args);

                    if (decoded.name === 'FailedOp') {
                        throw new Error(`EntryPoint FailedOp: ${decoded.args[1]}`);
                    }
                }
            }

            throw new Error(`handleOps execution failed: ${error.message}`);
        }
    }

    /**
     * Simulate UserOperations with EntryPoint via eth_call
     * This does REAL validation without costing gas
     */
    async simulateHandleOps(
        userOps: UserOperation[],
        beneficiary?: string
    ): Promise<{
        success: boolean;
        error?: string;
        errorCode?: string;
        gasEstimate?: bigint;
    }> {
        console.log(`🔍 Simulating ${userOps.length} UserOperation(s) with EntryPoint...`);

        const entryPointWithSigner = this.entryPointContract.connect(this.signer) as Contract;

        try {
            // Pack all UserOperations
            const packedUserOps = userOps.map(userOp => {
                const packed = packUserOp(userOp);
                return [
                    packed.sender,
                    ethers.toBeHex(packed.nonce, 32),
                    packed.initCode,
                    packed.callData,
                    packed.accountGasLimits,
                    ethers.toBeHex(packed.preVerificationGas, 32),
                    packed.gasFees,
                    packed.paymasterAndData,
                    packed.signature
                ];
            });

            // Use provided beneficiary or default to bundler
            const targetBeneficiary = beneficiary || await this.getBundlerAddress();

            // Estimate gas first
            const gasEstimate = await this.estimateHandleOpsGas(userOps, targetBeneficiary);

            console.log(`⛽ Simulation gas estimate: ${gasEstimate}`);

            // Simulate via eth_call
            await entryPointWithSigner.handleOps.staticCall(
                packedUserOps,
                targetBeneficiary,
                {
                    gasLimit: gasEstimate
                }
            );

            console.log('✅ EntryPoint simulation successful');

            return {
                success: true,
                gasEstimate
            };

        } catch (error: any) {
            console.error('❌ EntryPoint simulation failed:', this.extractErrorDetails(error));

            // Extract EntryPoint error
            const entryPointError = this.decodeEntryPointError(error);

            return {
                success: false,
                error: entryPointError?.message || error.message,
                errorCode: entryPointError?.code,
                gasEstimate: 0n
            };
        }
    }

    /**
     * Execute aggregated operations (for signature aggregators)
     */
    async handleAggregatedOps(
        opsPerAggregator: Array<{
            userOps: UserOperation[];
            aggregator: string;
            signature: string;
        }>,
        beneficiary: string,
        gasLimit?: bigint
    ): Promise<{
        txHash: string;
        gasEstimate: bigint;
        effectiveGasPrice: bigint;
        maxFeePerGas: bigint;
        maxPriorityFeePerGas: bigint;
    }> {
        console.log(`🚀 Executing handleAggregatedOps for ${opsPerAggregator.length} aggregator(s)...`);

        const entryPointWithSigner = this.entryPointContract.connect(this.signer) as Contract;

        try {
            // Format ops for EntryPoint
            const formattedOps = opsPerAggregator.map(opa => ({
                userOps: opa.userOps.map(op => {
                    const packed = packUserOp(op);
                    return [
                        packed.sender,
                        ethers.toBeHex(packed.nonce, 32),
                        packed.initCode,
                        packed.callData,
                        packed.accountGasLimits,
                        ethers.toBeHex(packed.preVerificationGas, 32),
                        packed.gasFees,
                        packed.paymasterAndData,
                        packed.signature
                    ];
                }),
                aggregator: opa.aggregator,
                signature: opa.signature
            }));

            // Get current gas prices
            const gasPriceInfo = await this.getSonicGasPrice();
            const maxFeePerGas = BigInt(gasPriceInfo.maxFeePerGas);
            const maxPriorityFeePerGas = BigInt(gasPriceInfo.maxPriorityFeePerGas);
            const baseFee = await this.getCurrentBaseFee();
            const effectiveGasPrice = calculateEffectiveGasPrice(
                maxFeePerGas,
                maxPriorityFeePerGas,
                baseFee
            );

            // Calculate gas estimate
            let gasEstimate = 0n;
            for (const opa of opsPerAggregator) {
                const bundleGas = this.sonicGas.estimateBundleGas(opa.userOps);
                gasEstimate += bundleGas.totalGas;
            }

            gasEstimate = this.sonicGas.applySixtyThreeSixtyFourRule(gasEstimate);
            gasEstimate = this.sonicGas.addExecutionBuffer(gasEstimate, 20);

            // Final gas limit
            const finalGasLimit = gasLimit || gasEstimate;

            console.log(`💰 Aggregated Bundle Info:`);
            console.log(`   Aggregators: ${opsPerAggregator.length}`);
            console.log(`   Total UserOps: ${opsPerAggregator.reduce((sum, opa) => sum + opa.userOps.length, 0)}`);
            console.log(`   Gas Estimate: ${gasEstimate}`);
            console.log(`   Gas Limit: ${finalGasLimit}`);

            // Execute
            const tx = await entryPointWithSigner.handleAggregatedOps(
                formattedOps,
                beneficiary,
                {
                    gasLimit: finalGasLimit,
                    maxFeePerGas,
                    maxPriorityFeePerGas,
                    type: 2
                }
            );

            console.log(`✅ Aggregated ops submitted: ${tx.hash}`);

            return {
                txHash: tx.hash,
                gasEstimate,
                effectiveGasPrice,
                maxFeePerGas,
                maxPriorityFeePerGas
            };

        } catch (error: any) {
            console.error('❌ handleAggregatedOps failed:', this.extractErrorDetails(error));

            // Decode EntryPoint error
            if (error.data) {
                const decoded = this.decodeEntryPointErrorFromData(error.data);
                if (decoded) {
                    console.error(`🔍 Decoded EntryPoint error: ${decoded.name}`);
                    throw new Error(`EntryPoint ${decoded.name}: ${decoded.args}`);
                }
            }

            throw new Error(`handleAggregatedOps execution failed: ${error.message}`);
        }
    }

    /**
     * Estimate gas for handleOps
     */
    async estimateHandleOpsGas(userOps: UserOperation[], beneficiary: string): Promise<bigint> {
        console.log('⛽ Estimating handleOps gas...');

        const bundleGas = this.sonicGas.estimateBundleGas(userOps);
        const withOverhead = this.sonicGas.applySixtyThreeSixtyFourRule(BigInt(bundleGas.totalGas));

        console.log(`✅ Bundle gas estimate: ${bundleGas.totalGas}`);
        console.log(`   After 63/64 rule: ${withOverhead}`);

        return withOverhead;
    }

    /**
     * Get nonce from EntryPoint
     */
    async getNonce(sender: string, key: number = 0): Promise<string> {
        try {
            const nonce = await this.entryPointContract.getNonce(sender, key);
            return nonce.toString();
        } catch (error: any) {
            console.error('Failed to get nonce:', error.message);
            return '0';
        }
    }

    /**
     * Get deposit info from EntryPoint
     */
    async getDepositInfo(address: string): Promise<{
        deposit: string;
        staked: boolean;
        stake: string;
        unstakeDelaySec: number;
        withdrawTime: number;
    }> {
        try {
            const info = await this.entryPointContract.getDepositInfo(address);
            return {
                deposit: info.deposit.toString(),
                staked: info.staked,
                stake: info.stake.toString(),
                unstakeDelaySec: info.unstakeDelaySec,
                withdrawTime: info.withdrawTime
            };
        } catch (error: any) {
            console.error('Failed to get deposit info:', error.message);
            return {
                deposit: '0',
                staked: false,
                stake: '0',
                unstakeDelaySec: 0,
                withdrawTime: 0
            };
        }
    }

    /**
     * Get balance from EntryPoint
     */
    async getEntryPointBalance(address: string): Promise<string> {
        try {
            const balance = await this.entryPointContract.balanceOf(address);
            return balance.toString();
        } catch (error: any) {
            console.error('Failed to get EntryPoint balance:', error.message);
            return '0';
        }
    }

    /**
     * Get Sonic gas price
     */
    async getSonicGasPrice(): Promise<{
        maxFeePerGas: string;
        maxPriorityFeePerGas: string;
        baseFee: string;
        isSonicCompliant: boolean;
    }> {
        return await this.sonicGas.calculateGasPrice();
    }

    /**
     * Wait for transaction with timeout
     */
    async waitForTransaction(txHash: string, timeoutMs: number = 180000): Promise<ethers.TransactionReceipt | null> {
        console.log(`⏳ Waiting for transaction: ${txHash}`);

        try {
            const receipt = await this.provider.waitForTransaction(txHash, 1, timeoutMs);

            if (receipt) {
                console.log(`✅ Transaction confirmed in block: ${receipt.blockNumber}`);
                console.log(`   Status: ${receipt.status === 1 ? 'Success ✅' : 'Failed ❌'}`);
                console.log(`   Gas used: ${receipt.gasUsed.toString()}`);
                console.log(`   Effective gas price: ${ethers.formatUnits(receipt.gasPrice || 0n, 'gwei')} gwei`);
                console.log(`   Transaction type: ${receipt.type} (${receipt.type === 2 ? 'EIP-1559 ✅' : 'Legacy'})`);

                // Check for BeforeExecution event (NEW in v0.8.28)
                this.parseEntryPointEvents(receipt);
            }

            return receipt;
        } catch (error) {
            console.error('❌ Failed to wait for transaction:', error);
            return null;
        }
    }

    /**
     * Parse EntryPoint events from transaction receipt
     */
    private parseEntryPointEvents(receipt: ethers.TransactionReceipt): void {
        const iface = new ethers.Interface(ENTRY_POINT_ABI);
        let foundBeforeExecution = false;

        for (const log of receipt.logs) {
            try {
                const parsed = iface.parseLog(log);

                if (parsed?.name === 'BeforeExecution') {
                    foundBeforeExecution = true;
                    console.log(`📊 BeforeExecution event found (EntryPoint v0.8.28)`);
                }
                else if (parsed?.name === 'UserOperationEvent') {
                    console.log(`📊 UserOperationEvent:`);
                    console.log(`   Hash: ${parsed.args.userOpHash}`);
                    console.log(`   Sender: ${parsed.args.sender}`);
                    console.log(`   Paymaster: ${parsed.args.paymaster}`);
                    console.log(`   Success: ${parsed.args.success ? '✅ YES' : '❌ NO'}`);
                    console.log(`   Gas cost: ${ethers.formatEther(parsed.args.actualGasCost)} ETH`);
                    console.log(`   Gas used: ${parsed.args.actualGasUsed}`);
                }
                else if (parsed?.name === 'UserOperationRevertReason') {
                    console.log(`❌ UserOperationRevertReason:`);
                    console.log(`   Hash: ${parsed.args.userOpHash}`);
                    console.log(`   Sender: ${parsed.args.sender}`);

                    try {
                        const revertReason = ethers.toUtf8String(parsed.args.revertReason).replace(/\0/g, '');
                        console.log(`   Reason: ${revertReason}`);
                    } catch {
                        console.log(`   Reason (hex): ${parsed.args.revertReason}`);
                    }
                }
                else if (parsed?.name === 'AccountDeployed') {
                    console.log(`🏗️  AccountDeployed:`);
                    console.log(`   Hash: ${parsed.args.userOpHash}`);
                    console.log(`   Sender: ${parsed.args.sender}`);
                    console.log(`   Factory: ${parsed.args.factory}`);
                    console.log(`   Paymaster: ${parsed.args.paymaster}`);
                }
                else if (parsed?.name === 'UserOperationPrefundTooLow') {
                    console.log(`⚠️ UserOperationPrefundTooLow:`);
                    console.log(`   Hash: ${parsed.args.userOpHash}`);
                    console.log(`   Sender: ${parsed.args.sender}`);
                    console.log(`   Nonce: ${parsed.args.nonce}`);
                }
            } catch {
                // Not an EntryPoint event
            }
        }

        if (!foundBeforeExecution) {
            console.warn(`⚠️ BeforeExecution event not found - check EntryPoint version`);
        }
    }

    /**
     * Decode EntryPoint error from raw data
     */
    private decodeEntryPointErrorFromData(errorData: string): any {
        if (!errorData || errorData === '0x') return null;

        try {
            const iface = new ethers.Interface(ENTRYPOINT_ERROR_SIGNATURES);
            return iface.parseError(errorData);
        } catch {
            return null;
        }
    }

    /**
     * Helper for Error Decoding
     */
    private decodeEntryPointError(error: any): {
        code: string;
        message: string;
        opIndex?: number;
    } | null {
        // Check for error data
        const errorData = error.info?.error?.data || error.data;

        if (!errorData) {
            return null;
        }

        // Check for EntryPoint special revert codes
        if (errorData === '0x' + 'deaddead'.padStart(64, '0')) {
            return {
                code: 'AA95',
                message: 'INNER_OUT_OF_GAS - EntryPoint 63/64 rule failed'
            };
        }

        if (errorData === '0x' + 'deadaa51'.padStart(64, '0')) {
            return {
                code: 'AA21',
                message: 'INNER_REVERT_LOW_PREFUND - Prefund too low'
            };
        }

        // Try to decode EntryPoint error
        const errorSignatures = [
            'error FailedOp(uint256 opIndex, string reason)',
            'error FailedOpWithRevert(uint256 opIndex, string message, bytes revertData)'
        ];

        for (const sig of errorSignatures) {
            try {
                const iface = new ethers.Interface([sig]);
                const decoded = iface.parseError(errorData);

                if (decoded && decoded.name === 'FailedOp') {
                    const opIndex = Number(decoded.args[0]);
                    const message = decoded.args[1];

                    // Extract AAxx error code
                    const match = message.match(/AA\d+/);

                    return {
                        code: match ? match[0] : 'AA23',
                        message: message,
                        opIndex
                    };
                }
            } catch {
                // Try next signature
            }
        }

        return null;
    }

    /**
     * Extract error code from reason string
     */
    private extractErrorCode(reason: string): string | null {
        // Look for AAxx pattern
        const match = reason.match(/AA\d+/);
        return match ? match[0] : null;
    }

    /**
     * Helper: Extract error details
     */
    private extractErrorDetails(error: any): string {
        if (!error) return 'Unknown error';

        let details = `Message: ${error.message || error.shortMessage || 'No message'}`;

        if (error.code) details += `\nCode: ${error.code}`;
        if (error.info?.error?.message) details += `\nInfo: ${error.info.error.message}`;
        if (error.data) {
            details += `\nData: ${error.data.substring(0, 100)}...`;

            // Check for EntryPoint special revert codes
            if (error.data === '0x' + 'deaddead'.padStart(64, '0')) {
                details += '\n⚠️ EntryPoint INNER_OUT_OF_GAS (63/64 rule failed)';
            }
            if (error.data === '0x' + 'deadaa51'.padStart(64, '0')) {
                details += '\n⚠️ EntryPoint INNER_REVERT_LOW_PREFUND (prefund too low)';
            }
        }

        return details;
    }

    /**
     * Get provider
     */
    getProvider(): ethers.JsonRpcProvider {
        return this.provider;
    }

    /**
     * Get EntryPoint contract
     */
    getEntryPointContract(): Contract {
        return this.entryPointContract;
    }

    /**
     * Get EntryPoint address
     */
    getEntryPointAddress(): string {
        return this.entryPointAddress;
    }

    /**
     * Get chain ID
     */
    getChainId(): number {
        return this.chainId;
    }

    /**
     * Get bundler address
     */
    async getBundlerAddress(): Promise<string> {
        return await this.signer.getAddress();
    }

    /**
     * Get Sonic gas calculator
     */
    getSonicGasCalculator(): SonicGasCalculator {
        return this.sonicGas;
    }

    /**
     * Get code at address
     */
    async getCode(address: string): Promise<string> {
        return await this.provider.getCode(address);
    }

    /**
     * Send transaction
     */
    async sendTransaction(tx: any): Promise<any> {
        return await this.signer.sendTransaction(tx);
    }

    /**
     * Get current base fee
     */
    async getCurrentBaseFee(): Promise<bigint> {
        const block = await this.provider.getBlock('latest');
        return block?.baseFeePerGas || 0n;
    }

    /**
     * Validate UserOperation gas meets EntryPoint requirements
     */
    async validateUserOpGas(userOp: UserOperation): Promise<{
        valid: boolean;
        issues: string[];
        effectiveGasPrice?: bigint;
        requiredPrefund?: bigint;
    }> {
        const issues: string[] = [];

        try {
            // Get current gas prices
            const gasPriceInfo = await this.sonicGas.calculateGasPrice();
            const maxFeePerGas = BigInt(userOp.maxFeePerGas || '0');
            const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas || '0');
            const baseFee = await this.getCurrentBaseFee();

            // Validate gas price
            const gasValidation = this.sonicGas.validateGasPrice(
                maxFeePerGas,
                maxPriorityFeePerGas,
                baseFee
            );

            if (!gasValidation.isValid) {
                issues.push(...gasValidation.errors);
            }
            if (gasValidation.warnings.length > 0) {
                issues.push(...gasValidation.warnings.map(w => `Warning: ${w}`));
            }

            // Calculate effective gas price
            const effectiveGasPrice = gasValidation.effectiveGasPrice ||
                calculateEffectiveGasPrice(maxFeePerGas, maxPriorityFeePerGas, baseFee);

            // Calculate required prefund
            const requiredPrefund = this.sonicGas.calculateRequiredPrefund(userOp, effectiveGasPrice);

            // Check if account has sufficient deposit
            if (!userOp.paymasterAndData || userOp.paymasterAndData === '0x') {
                const balance = await this.getEntryPointBalance(userOp.sender);
                if (BigInt(balance) < requiredPrefund) {
                    issues.push(`Account ${userOp.sender} deposit ${balance} < required ${requiredPrefund}`);
                }
            }

            // Check paymaster deposit if using paymaster
            if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
                // Extract paymaster address from paymasterAndData
                const paymasterData = userOp.paymasterAndData.slice(2);
                const paymasterAddress = '0x' + paymasterData.slice(0, 40);

                const balance = await this.getEntryPointBalance(paymasterAddress);
                if (BigInt(balance) < requiredPrefund) {
                    issues.push(`Paymaster ${paymasterAddress} deposit ${balance} < required ${requiredPrefund}`);
                }
            }

            return {
                valid: issues.length === 0,
                issues,
                effectiveGasPrice,
                requiredPrefund
            };

        } catch (error: any) {
            issues.push(`Error validating gas: ${error.message}`);
            return {
                valid: false,
                issues
            };
        }
    }
}