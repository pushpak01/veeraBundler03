// src/validation/UserOperationValidator.ts
import { ethers, Contract } from 'ethers';
import {
    UserOperation,
    ENTRYPOINT_CONSTANTS,
    ENTRYPOINT_ERROR_CODES,
    validateUserOp,
    calculateRequiredPrefund,
    calculateEffectiveGasPrice,
    packUserOp,
    parsePaymasterData
} from '../types/index';
import { BlockchainService } from '../blockchain/BlockchainService';
import { SonicGasCalculator } from '../gas/SonicGasCalculator';

// ✅ ADDED: Standard interfaces for ALL accounts and paymasters
const STANDARD_ACCOUNT_ABI = [
    "function validateUserOp(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) calldata userOp, bytes32 userOpHash, uint256 missingAccountFunds) external returns (uint256 validationData)"
];

const STANDARD_PAYMASTER_ABI = [
    "function validatePaymasterUserOp(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) calldata userOp, bytes32 userOpHash, uint256 maxCost) external returns (bytes memory context, uint256 validationData)"
];

export class UserOperationValidator {
    private blockchainService: BlockchainService;
    private sonicGas: SonicGasCalculator;
    private entryPointAddress: string;
    private chainId: number;
    private isSonicChain: boolean;

    constructor(
        blockchainService: BlockchainService,
        entryPointAddress: string,
        chainId: number
    ) {
        this.blockchainService = blockchainService;
        this.sonicGas = blockchainService.getSonicGasCalculator();
        this.entryPointAddress = entryPointAddress.toLowerCase();
        this.chainId = chainId;
        this.isSonicChain = this.chainId === 14601;

        console.log('🔥 UserOperationValidator initialized');
        console.log(`   Chain ID: ${this.chainId}`);
        console.log(`   Is Sonic: ${this.isSonicChain}`);
        console.log(`   EntryPoint: ${entryPointAddress}`);
        console.log(`   EntryPoint Version: v0.8.28 (With smart contract validation)`);
    }

    async validate(userOp: UserOperation): Promise<{
        isValid: boolean;
        error?: string;
        errorCode?: string;
        userOpHash?: string;
        validationData?: bigint;
        paymasterContext?: string;
        requiredPrefund?: bigint;
        effectiveGasPrice?: bigint;
    }> {
        console.log('\n🔍 Starting UserOperation validation (ERC-4337 v0.8.28)...');
        console.log('   Sender:', userOp.sender);
        console.log('   Nonce:', userOp.nonce);
        console.log('   Has initCode?', userOp.initCode && userOp.initCode !== '0x' ? '✅ YES' : '❌ NO');
        console.log('   Has paymaster?', userOp.paymasterAndData && userOp.paymasterAndData !== '0x' ? '✅ YES' : '❌ NO');
        console.log('   Is EIP-7702?', userOp.isEip7702 ? '✅ YES' : '❌ NO');

        // 1. Basic format validation
        const formatValidation = validateUserOp(userOp, BigInt(this.chainId));
        if (!formatValidation.isValid) {
            return {
                isValid: false,
                error: `Invalid UserOperation format: ${formatValidation.errors.join(', ')}`,
                errorCode: 'INVALID_FORMAT'
            };
        }

        if (formatValidation.warnings.length > 0) {
            console.log('⚠️ Warnings:', formatValidation.warnings);
        }

        // 2. Get UserOperation hash
        let userOpHash: string;
        try {
            userOpHash = await this.blockchainService.getUserOpHash(userOp);
            console.log('✅ UserOp Hash:', userOpHash);
        } catch (error: any) {
            return {
                isValid: false,
                error: `Failed to compute UserOperation hash: ${error.message}`,
                errorCode: 'HASH_ERROR'
            };
        }

        // 3. ✅ ADDED: Validate with SMART ACCOUNT (SIGNATURE CHECK!)
        console.log('🔐 Validating signature with Smart Account...');
        const accountValidation = await this.validateWithAccountContract(userOp, userOpHash);
        if (!accountValidation.isValid) {
            return {
                isValid: false,
                error: accountValidation.error,
                errorCode: accountValidation.errorCode || 'AA23', // Account validation failed
                userOpHash
            };
        }
        console.log('✅ Smart Account validation passed');

        // 4. ✅ ADDED: Validate with PAYMASTER if exists
        let paymasterContext: string | undefined;
        let paymasterValidationData: bigint | undefined;

        if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
            console.log('💰 Validating with Paymaster...');
            const paymasterValidation = await this.validateWithPaymasterContract(userOp, userOpHash);
            if (!paymasterValidation.isValid) {
                return {
                    isValid: false,
                    error: paymasterValidation.error,
                    errorCode: paymasterValidation.errorCode || 'AA33', // Paymaster validation failed
                    userOpHash
                };
            }
            paymasterContext = paymasterValidation.context;
            paymasterValidationData = paymasterValidation.validationData;
            console.log('✅ Paymaster validation passed');
        }

        // 5. Validate gas price meets Sonic requirements
        if (this.isSonicChain) {
            const gasValidation = await this.validateSonicGasPrice(userOp);
            if (!gasValidation.isValid) {
                return {
                    isValid: false,
                    error: `Sonic gas validation failed: ${gasValidation.error}`,
                    errorCode: 'INVALID_GAS',
                    userOpHash,
                    validationData: gasValidation.details
                };
            }
            console.log('✅ Sonic gas validation passed');
        }

        // 6. Check account state (deployment)
        const accountStateValidation = await this.validateAccountState(userOp);
        if (!accountStateValidation.isValid) {
            console.error('❌ Account validation failed:', accountStateValidation.error);

            return {
                isValid: false,
                error: accountStateValidation.error,
                errorCode: accountStateValidation.errorCode || 'VALIDATION_FAILED',
                userOpHash,
                validationData: accountStateValidation.validationData
            };
        }
        console.log('✅ Account state validation passed');

        // 7. Calculate required prefund and effective gas price
        const baseFee = await this.blockchainService.getCurrentBaseFee();
        const maxFeePerGas = BigInt(userOp.maxFeePerGas);
        const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas);

        const effectiveGasPrice = calculateEffectiveGasPrice(
            maxFeePerGas,
            maxPriorityFeePerGas,
            baseFee
        );

        const requiredPrefund = calculateRequiredPrefund(userOp, effectiveGasPrice);

        console.log('💰 Gas Analysis:');
        console.log(`   Effective gas price: ${ethers.formatUnits(effectiveGasPrice, 'gwei')} gwei`);
        console.log(`   Required prefund: ${ethers.formatEther(requiredPrefund)} ETH`);
        console.log(`   Base fee: ${ethers.formatUnits(baseFee, 'gwei')} gwei`);

        // 8. Check deposit balance
        const depositCheck = await this.checkDepositBalance(userOp, requiredPrefund);
        if (!depositCheck.isValid) {
            return {
                isValid: false,
                error: depositCheck.error,
                errorCode: 'INSUFFICIENT_DEPOSIT',
                userOpHash,
                requiredPrefund,
                effectiveGasPrice
            };
        }
        console.log('✅ Deposit check passed');

        // 9. Check nonce
        const nonceValidation = await this.validateNonce(userOp);
        if (!nonceValidation.isValid) {
            return {
                isValid: false,
                error: nonceValidation.error,
                errorCode: 'INVALID_NONCE',
                userOpHash
            };
        }
        console.log('✅ Nonce validation passed');

        // ✅ All validations passed!
        console.log('✅✅✅ All validations passed!');

        // STEP 2: FINAL ENTRYPOINT SIMULATION
        console.log('🎯 Final EntryPoint simulation...');
        try {
            await this.simulateWithEntryPoint(userOp);
            console.log('✅ EntryPoint simulation passed');
        } catch (error: any) {
            console.error('❌ EntryPoint simulation failed:', error.message);
            return {
                isValid: false,
                error: `EntryPoint final check failed: ${error.message}`,
                userOpHash
            };
        }

        console.log('   UserOperation ready for bundling');
        console.log('   Signature verified by Smart Account');
        console.log('   Gas requirements met');
        console.log('   Sufficient deposit available');
        console.log('   EntryPoint simulation successful');

        return {
            isValid: true,
            userOpHash,
            validationData: accountValidation.validationData || 0n,
            paymasterContext,
            requiredPrefund,
            effectiveGasPrice
        };
    }

    // ✅ ADDED: Validate with Smart Account Contract (SIGNATURE CHECK!)
    private async validateWithAccountContract(
        userOp: UserOperation,
        userOpHash: string
    ): Promise<{
        isValid: boolean;
        error?: string;
        errorCode?: string;
        validationData?: bigint;
    }> {
        try {
            const packedUserOp = packUserOp(userOp);

            // Create contract instance for the user's Smart Account
            const accountContract = new Contract(
                userOp.sender,
                STANDARD_ACCOUNT_ABI,
                this.blockchainService.getProvider()
            );

            // Missing account funds (0 if paymaster exists, otherwise actual missing amount)
            let missingAccountFunds = 0n;
            if (!userOp.paymasterAndData || userOp.paymasterAndData === '0x') {
                const baseFee = await this.blockchainService.getCurrentBaseFee();
                const maxFeePerGas = BigInt(userOp.maxFeePerGas);
                const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas);
                const effectiveGasPrice = calculateEffectiveGasPrice(maxFeePerGas, maxPriorityFeePerGas, baseFee);
                const requiredPrefund = calculateRequiredPrefund(userOp, effectiveGasPrice);

                const balance = await this.blockchainService.getEntryPointBalance(userOp.sender);
                const balanceBigInt = BigInt(balance);

                if (balanceBigInt < requiredPrefund) {
                    missingAccountFunds = requiredPrefund - balanceBigInt;
                }
            }

            // ✅ CRITICAL: Call account's validateUserOp function
            // This is what EntryPoint will call - we call it first to check
            const validationData = await accountContract.validateUserOp.staticCall(
                [
                    packedUserOp.sender,
                    packedUserOp.nonce,
                    packedUserOp.initCode,
                    packedUserOp.callData,
                    packedUserOp.accountGasLimits,
                    packedUserOp.preVerificationGas,
                    packedUserOp.gasFees,
                    packedUserOp.paymasterAndData,
                    packedUserOp.signature
                ],
                userOpHash,
                missingAccountFunds
            );

            console.log(`   Account validation data: 0x${validationData.toString(16)}`);

            // Parse validation data to check for errors
            const validationDataBigInt = BigInt(validationData);
            const aggregator = validationDataBigInt & ((1n << 160n) - 1n);

            if (aggregator === 1n) {
                // SIG_VALIDATION_FAILED
                return {
                    isValid: false,
                    error: 'Signature validation failed',
                    errorCode: 'AA24'
                };
            } else if (aggregator > 1n) {
                // Signature aggregator required
                console.log(`   Aggregator required: 0x${aggregator.toString(16).padStart(40, '0')}`);
            }

            return {
                isValid: true,
                validationData: validationDataBigInt
            };

        } catch (error: any) {
            console.error('❌ Smart Account validation failed:', error.message);

            // Check if account exists
            const code = await this.blockchainService.getCode(userOp.sender);
            if (code === '0x') {
                return {
                    isValid: false,
                    error: 'Account not deployed',
                    errorCode: 'AA20'
                };
            }

            return {
                isValid: false,
                error: `Account validation reverted: ${error.message}`,
                errorCode: 'AA23'
            };
        }
    }

    // ✅ ADDED: Validate with Paymaster Contract
    private async validateWithPaymasterContract(
        userOp: UserOperation,
        userOpHash: string
    ): Promise<{
        isValid: boolean;
        error?: string;
        errorCode?: string;
        context?: string;
        validationData?: bigint;
    }> {
        try {
            const paymasterData = parsePaymasterData(userOp.paymasterAndData!);
            const paymasterAddress = paymasterData.address;

            const packedUserOp = packUserOp(userOp);

            // Create contract instance for paymaster
            const paymasterContract = new Contract(
                paymasterAddress,
                STANDARD_PAYMASTER_ABI,
                this.blockchainService.getProvider()
            );

            // Calculate max cost (required prefund)
            const baseFee = await this.blockchainService.getCurrentBaseFee();
            const maxFeePerGas = BigInt(userOp.maxFeePerGas);
            const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas);
            const effectiveGasPrice = calculateEffectiveGasPrice(maxFeePerGas, maxPriorityFeePerGas, baseFee);
            const maxCost = calculateRequiredPrefund(userOp, effectiveGasPrice);

            // ✅ CRITICAL: Call paymaster's validatePaymasterUserOp function
            const result = await paymasterContract.validatePaymasterUserOp.staticCall(
                [
                    packedUserOp.sender,
                    packedUserOp.nonce,
                    packedUserOp.initCode,
                    packedUserOp.callData,
                    packedUserOp.accountGasLimits,
                    packedUserOp.preVerificationGas,
                    packedUserOp.gasFees,
                    packedUserOp.paymasterAndData,
                    packedUserOp.signature
                ],
                userOpHash,
                maxCost
            );

            const [context, validationData] = result;
            const validationDataBigInt = BigInt(validationData);

            console.log(`   Paymaster validation data: 0x${validationDataBigInt.toString(16)}`);
            console.log(`   Context length: ${context.length} bytes`);

            // Check validation data for errors
            const aggregator = validationDataBigInt & ((1n << 160n) - 1n);
            if (aggregator > 0n) {
                return {
                    isValid: false,
                    error: 'Paymaster signature error',
                    errorCode: 'AA34'
                };
            }

            return {
                isValid: true,
                context: ethers.hexlify(context),
                validationData: validationDataBigInt
            };

        } catch (error: any) {
            console.error('❌ Paymaster validation failed:', error.message);
            return {
                isValid: false,
                error: `Paymaster validation reverted: ${error.message}`,
                errorCode: 'AA33'
            };
        }
    }

    /**
     * Validate account state offline
     */
    private async validateAccountState(
        userOp: UserOperation
    ): Promise<{
        isValid: boolean;
        error?: string;
        errorCode?: string;
        validationData?: bigint;
    }> {
        try {
            // Check if account exists (for accounts with initCode)
            if (userOp.initCode && userOp.initCode !== '0x') {
                const code = await this.blockchainService.getCode(userOp.sender);
                if (code !== '0x') {
                    return {
                        isValid: false,
                        error: 'Account already deployed',
                        errorCode: 'AA10'
                    };
                }

                // Check EIP-7702 format
                if (userOp.isEip7702) {
                    if (!userOp.delegateAddress) {
                        return {
                            isValid: false,
                            error: 'EIP-7702 requires delegate address',
                            errorCode: 'INVALID_EIP7702'
                        };
                    }
                    console.log(`✅ EIP-7702 initCode detected with delegate: ${userOp.delegateAddress}`);
                }
            } else {
                // For existing accounts, check they have code
                const code = await this.blockchainService.getCode(userOp.sender);
                if (code === '0x') {
                    return {
                        isValid: false,
                        error: 'Account not deployed',
                        errorCode: 'AA20'
                    };
                }
            }

            return { isValid: true };

        } catch (error: any) {
            return {
                isValid: false,
                error: `Account state check failed: ${error.message}`,
                errorCode: 'ACCOUNT_CHECK_ERROR'
            };
        }
    }

    /**
     * Validate nonce offline
     */
    private async validateNonce(userOp: UserOperation): Promise<{
        isValid: boolean;
        error?: string;
    }> {
        try {
            // Parse nonce structure: [192-bit key][64-bit sequence]
            const nonce = BigInt(userOp.nonce);
            const key = nonce >> 64n;
            const sequence = nonce & ((1n << 64n) - 1n);

            // Get current nonce from EntryPoint
            const currentNonce = await this.blockchainService.getNonce(userOp.sender, Number(key));
            const currentNonceBig = BigInt(currentNonce);
            const currentSequence = currentNonceBig & ((1n << 64n) - 1n);

            console.log(`📊 Nonce Analysis:`);
            console.log(`   Nonce: ${nonce}`);
            console.log(`   Key: ${key} (${key.toString(16)})`);
            console.log(`   Expected sequence: ${sequence}`);
            console.log(`   Current sequence: ${currentSequence}`);

            // Nonce must be exactly currentSequence
            if (sequence !== currentSequence) {
                return {
                    isValid: false,
                    error: `Invalid nonce: expected sequence ${currentSequence}, got ${sequence}`
                };
            }

            return { isValid: true };

        } catch (error: any) {
            return {
                isValid: false,
                error: `Nonce validation failed: ${error.message}`
            };
        }
    }

    private async validateSonicGasPrice(userOp: UserOperation): Promise<{
        isValid: boolean;
        error?: string;
        details?: any;
    }> {
        try {
            const maxFeePerGas = BigInt(userOp.maxFeePerGas || '0');
            const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas || '0');

            // Get current base fee
            const baseFee = await this.blockchainService.getCurrentBaseFee();

            const validation = this.sonicGas.validateGasPrice(
                maxFeePerGas,
                maxPriorityFeePerGas,
                baseFee
            );

            if (!validation.isValid) {
                return {
                    isValid: false,
                    error: validation.errors.join(', '),
                    details: {
                        userOpGas: {
                            maxFeePerGas: maxFeePerGas.toString(),
                            maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
                            maxFeePerGasGwei: ethers.formatUnits(maxFeePerGas, 'gwei') + ' gwei'
                        },
                        currentBaseFee: baseFee.toString(),
                        sonicRequirements: {
                            minTotal: ENTRYPOINT_CONSTANTS.SONIC_MIN_TOTAL_GAS_PRICE.toString(),
                            minTotalGwei: ethers.formatUnits(ENTRYPOINT_CONSTANTS.SONIC_MIN_TOTAL_GAS_PRICE, 'gwei') + ' gwei'
                        },
                        effectiveGasPrice: validation.effectiveGasPrice?.toString()
                    }
                };
            }

            return {
                isValid: true,
                details: {
                    sonicCompliant: true,
                    gasPrice: this.sonicGas.formatGasForLogging(maxFeePerGas),
                    effectiveGasPrice: validation.effectiveGasPrice?.toString()
                }
            };

        } catch (error: any) {
            return {
                isValid: false,
                error: `Failed to validate Sonic gas: ${error.message}`
            };
        }
    }

    private async checkDepositBalance(
        userOp: UserOperation,
        requiredPrefund: bigint
    ): Promise<{
        isValid: boolean;
        error?: string;
        balance?: bigint;
    }> {
        try {
            if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
                // Check paymaster deposit
                const paymasterData = parsePaymasterData(userOp.paymasterAndData);
                const paymasterAddress = paymasterData.address;

                const balance = await this.blockchainService.getEntryPointBalance(paymasterAddress);
                const balanceBigInt = BigInt(balance);

                console.log(`💰 Paymaster ${paymasterAddress} deposit: ${ethers.formatEther(balanceBigInt)} ETH`);
                console.log(`   Required: ${ethers.formatEther(requiredPrefund)} ETH`);

                if (balanceBigInt < requiredPrefund) {
                    return {
                        isValid: false,
                        error: `Paymaster deposit insufficient: ${ethers.formatEther(balanceBigInt)} ETH < ${ethers.formatEther(requiredPrefund)} ETH required`,
                        balance: balanceBigInt
                    };
                }

                return { isValid: true, balance: balanceBigInt };

            } else {
                // Check account deposit
                const balance = await this.blockchainService.getEntryPointBalance(userOp.sender);
                const balanceBigInt = BigInt(balance);

                console.log(`💰 Account ${userOp.sender} deposit: ${ethers.formatEther(balanceBigInt)} ETH`);
                console.log(`   Required: ${ethers.formatEther(requiredPrefund)} ETH`);

                if (balanceBigInt < requiredPrefund) {
                    return {
                        isValid: false,
                        error: `Account deposit insufficient: ${ethers.formatEther(balanceBigInt)} ETH < ${ethers.formatEther(requiredPrefund)} ETH required`,
                        balance: balanceBigInt
                    };
                }

                return { isValid: true, balance: balanceBigInt };
            }
        } catch (error: any) {
            return {
                isValid: false,
                error: `Failed to check deposit balance: ${error.message}`
            };
        }
    }

    // ✅ ADDED: Missing estimateGas method
    async estimateGas(userOp: UserOperation): Promise<{
        callGasLimit: bigint;
        verificationGasLimit: bigint;
        preVerificationGas: bigint;
        maxFeePerGas: bigint;
        maxPriorityFeePerGas: bigint;
    }> {
        console.log('🔧 Estimating gas for UserOperation...');

        try {
            // Get base fee
            const baseFee = await this.blockchainService.getCurrentBaseFee();

            // Estimate call gas limit
            let callGasLimit = 0n;
            if (userOp.callData && userOp.callData !== '0x') {
                const estimatedCallGas = await this.blockchainService.estimateGas(userOp);
                callGasLimit = BigInt(estimatedCallGas);
                console.log(`   Estimated call gas: ${callGasLimit}`);
            }

            // Estimate verification gas (account + paymaster validation)
            let verificationGasLimit = 0n;

            // Account validation gas estimation
            if (userOp.initCode && userOp.initCode !== '0x') {
                // Account deployment + validation
                verificationGasLimit += 200000n; // Base deployment gas
            } else {
                // Just validation
                verificationGasLimit += 100000n; // Base validation gas
            }

            // Paymaster validation gas estimation if exists
            if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
                verificationGasLimit += 50000n; // Paymaster validation gas
            }

            // Calculate preVerificationGas
            const preVerificationGas = this.calculatePreVerificationGas(userOp);

            // Get optimal gas prices
            const { maxFeePerGas, maxPriorityFeePerGas } = await this.getOptimalGasPrices();

            console.log('✅ Gas estimation complete:');
            console.log(`   Call gas limit: ${callGasLimit}`);
            console.log(`   Verification gas limit: ${verificationGasLimit}`);
            console.log(`   Pre-verification gas: ${preVerificationGas}`);
            console.log(`   Max fee per gas: ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Max priority fee per gas: ${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')} gwei`);

            return {
                callGasLimit,
                verificationGasLimit,
                preVerificationGas,
                maxFeePerGas,
                maxPriorityFeePerGas
            };

        } catch (error: any) {
            console.error('❌ Gas estimation failed:', error.message);
            throw new Error(`Gas estimation failed: ${error.message}`);
        }
    }

    // ✅ ADDED: Missing debugUserOp method
    async debugUserOp(userOp: UserOperation): Promise<{
        simulation: any;
        validation: any;
        gasAnalysis: any;
    }> {
        console.log('🐛 Debugging UserOperation...');

        try {
            // Run full validation first
            const validationResult = await this.validate(userOp);

            // Get userOp hash
            const userOpHash = await this.blockchainService.getUserOpHash(userOp);

            // Get gas analysis
            const baseFee = await this.blockchainService.getCurrentBaseFee();
            const maxFeePerGas = BigInt(userOp.maxFeePerGas || '0');
            const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas || '0');
            const effectiveGasPrice = calculateEffectiveGasPrice(maxFeePerGas, maxPriorityFeePerGas, baseFee);
            const requiredPrefund = calculateRequiredPrefund(userOp, effectiveGasPrice);

            // Check account code
            const accountCode = await this.blockchainService.getCode(userOp.sender);

            // Check entry point compatibility
            const entryPointInfo = await this.checkEntryPointCompatibility();

            // Check deposit
            let depositBalance = 0n;
            if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
                const paymasterData = parsePaymasterData(userOp.paymasterAndData);
                depositBalance = await this.blockchainService.getEntryPointBalance(paymasterData.address);
            } else {
                depositBalance = await this.blockchainService.getEntryPointBalance(userOp.sender);
            }

            // Get nonce info
            const nonce = BigInt(userOp.nonce);
            const nonceKey = nonce >> 64n;
            const nonceSequence = nonce & ((1n << 64n) - 1n);
            const currentNonce = await this.blockchainService.getNonce(userOp.sender, Number(nonceKey));

            const debugInfo = {
                simulation: {
                    userOpHash,
                    chainId: this.chainId,
                    entryPoint: this.entryPointAddress,
                    timestamp: new Date().toISOString()
                },
                validation: {
                    isValid: validationResult.isValid,
                    error: validationResult.error,
                    errorCode: validationResult.errorCode,
                    validationData: validationResult.validationData?.toString(16),
                    paymasterContext: validationResult.paymasterContext
                },
                gasAnalysis: {
                    maxFeePerGas: maxFeePerGas.toString(),
                    maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
                    baseFee: baseFee.toString(),
                    effectiveGasPrice: effectiveGasPrice.toString(),
                    requiredPrefund: requiredPrefund.toString(),
                    requiredPrefundEth: ethers.formatEther(requiredPrefund),
                    depositBalance: depositBalance.toString(),
                    depositBalanceEth: ethers.formatEther(depositBalance),
                    isSonicChain: this.isSonicChain
                },
                accountState: {
                    address: userOp.sender,
                    hasCode: accountCode !== '0x',
                    isDeployed: accountCode !== '0x',
                    initCode: userOp.initCode && userOp.initCode !== '0x' ? 'Present' : 'None',
                    isEip7702: userOp.isEip7702,
                    delegateAddress: userOp.delegateAddress
                },
                nonceAnalysis: {
                    nonce: nonce.toString(),
                    nonceKey: nonceKey.toString(),
                    nonceSequence: nonceSequence.toString(),
                    currentNonce: currentNonce.toString(),
                    isValid: nonceSequence === (BigInt(currentNonce) & ((1n << 64n) - 1n))
                },
                entryPoint: entryPointInfo
            };

            console.log('✅ Debug information collected');
            return debugInfo;

        } catch (error: any) {
            console.error('❌ Debug failed:', error.message);
            throw new Error(`Debug failed: ${error.message}`);
        }
    }

    // ✅ ADDED: Helper method for preVerificationGas calculation
    private calculatePreVerificationGas(userOp: UserOperation): bigint {
        // Base preVerificationGas from EntryPoint constants
        let preVerificationGas = ENTRYPOINT_CONSTANTS.PRE_VERIFICATION_GAS;

        // Add gas for initCode if present
        if (userOp.initCode && userOp.initCode !== '0x') {
            preVerificationGas += 2600n; // Additional gas for account creation
        }

        // Add gas for paymaster data if present
        if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
            const paymasterData = parsePaymasterData(userOp.paymasterAndData);
            preVerificationGas += BigInt(paymasterData.data.length) * 16n; // Gas for data
        }

        // Add gas for signature
        if (userOp.signature && userOp.signature !== '0x') {
            preVerificationGas += BigInt(userOp.signature.length) * 16n; // Gas for signature data
        }

        return preVerificationGas;
    }

    // ✅ ADDED: Helper method to get optimal gas prices
    private async getOptimalGasPrices(): Promise<{
        maxFeePerGas: bigint;
        maxPriorityFeePerGas: bigint;
    }> {
        const baseFee = await this.blockchainService.getCurrentBaseFee();

        if (this.isSonicChain) {
            // Sonic chain requires minimum gas price
            const minTotalGasPrice = ENTRYPOINT_CONSTANTS.SONIC_MIN_TOTAL_GAS_PRICE;
            const maxPriorityFeePerGas = 1000000000n; // 1 gwei
            const maxFeePerGas = baseFee + maxPriorityFeePerGas;

            // Ensure minimum gas price
            if (maxFeePerGas < minTotalGasPrice) {
                return {
                    maxFeePerGas: minTotalGasPrice,
                    maxPriorityFeePerGas: minTotalGasPrice - baseFee > 0n ? minTotalGasPrice - baseFee : 1000000000n
                };
            }

            return { maxFeePerGas, maxPriorityFeePerGas };
        } else {
            // For other chains, use standard pricing
            const maxPriorityFeePerGas = 1500000000n; // 1.5 gwei
            const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;

            return { maxFeePerGas, maxPriorityFeePerGas };
        }
    }

    // STEP 1: ADDED simulateWithEntryPoint method
    private async simulateWithEntryPoint(userOp: UserOperation): Promise<void> {
        const provider = this.blockchainService.getProvider();
        const entryPointContract = this.blockchainService.getEntryPointContract();

        // Pack UserOperation
        const packedUserOp = packUserOp(userOp);
        const userOpArray = [
            packedUserOp.sender,
            ethers.toBeHex(packedUserOp.nonce, 32),
            packedUserOp.initCode,
            packedUserOp.callData,
            packedUserOp.accountGasLimits,
            ethers.toBeHex(packedUserOp.preVerificationGas, 32),
            packedUserOp.gasFees,
            packedUserOp.paymasterAndData,
            packedUserOp.signature
        ];

        // Final EntryPoint check
        await provider.call({
            to: this.entryPointAddress,
            data: entryPointContract.interface.encodeFunctionData('handleOps', [
                [userOpArray],
                await this.blockchainService.getBundlerAddress()
            ]),
            from: await this.blockchainService.getBundlerAddress()
        });
    }

    async checkEntryPointCompatibility(): Promise<{
        address: string;
        version: string;
        chainId: number;
        isSonic: boolean;
        supportsSimulateValidation: boolean;
        constants: any;
    }> {
        // Check if simulateValidation exists
        let supportsSimulateValidation = false;
        try {
            const entryPointContract = this.blockchainService.getEntryPointContract();
            // Try to call simulateValidation with a dummy userop
            const dummyUserOp = [
                "0x0000000000000000000000000000000000000000", // sender
                "0x0", // nonce
                "0x", // initCode
                "0x", // callData
                "0x0000000000000000000000000000000000000000000000000000000000000000", // accountGasLimits
                "0x0", // preVerificationGas
                "0x0000000000000000000000000000000000000000000000000000000000000000", // gasFees
                "0x", // paymasterAndData
                "0x" // signature
            ];

            await entryPointContract.simulateValidation.staticCall(dummyUserOp);
            supportsSimulateValidation = true;
        } catch {
            supportsSimulateValidation = false;
        }

        return {
            address: this.entryPointAddress,
            version: 'v0.8.28',
            chainId: this.chainId,
            isSonic: this.isSonicChain,
            supportsSimulateValidation,
            constants: ENTRYPOINT_CONSTANTS
        };
    }
}