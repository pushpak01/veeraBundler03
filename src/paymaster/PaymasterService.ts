// src/paymaster/PaymasterService.ts - FINAL WORKING VERSION
import { ethers } from 'ethers';
interface PaymasterValidation {
    isValid: boolean;
    error?: string;
    context?: string;
    validationData?: string;
}

// Type-safe contract interface
interface VPaymasterContract extends ethers.BaseContract {
    validatePaymasterUserOp: {
        (userOp: any, userOpHash: string, maxCost: bigint): Promise<[string, bigint]>;
        staticCall: (userOp: any, userOpHash: string, maxCost: bigint) => Promise<[string, bigint]>;
    };
    postOp: (mode: number, context: string, actualGasCost: bigint, actualGasPrice: bigint) => Promise<ethers.ContractTransactionResponse>;
    trustAccount: (account: string) => Promise<ethers.ContractTransactionResponse>;
    trustFactory: (factory: string) => Promise<ethers.ContractTransactionResponse>;
    depositToEntryPoint: (options?: { value: bigint }) => Promise<ethers.ContractTransactionResponse>;

    // View functions
    isAccountTrusted: (account: string) => Promise<boolean>;
    isFactoryTrusted: (factory: string) => Promise<boolean>;
    getRemainingSpending: (account: string) => Promise<bigint>;
    getStats: () => Promise<[bigint, bigint, bigint]>;
    getEntryPointDepositInfo: () => Promise<[bigint, boolean, bigint, number]>;
}

export class PaymasterService {
    private paymasterContract: VPaymasterContract;
    private provider: ethers.JsonRpcProvider;
    private signer: ethers.Wallet;
    public paymasterAddress: string;

    constructor(
        provider: ethers.JsonRpcProvider,
        paymasterAddress: string,
        privateKey: string
    ) {
        this.provider = provider;
        this.paymasterAddress = paymasterAddress;

        // VPaymaster ABI
        const VPAYMASTER_ABI = [
            // Core functions
            "function validatePaymasterUserOp((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes) calldata userOp, bytes32 userOpHash, uint256 maxCost) external returns (bytes memory context, uint256 validationData)",
            "function postOp(uint8 mode, bytes calldata context, uint256 actualGasCost, uint256 actualUserOpFeePerGas) external",

            // Deposit management
            "function depositToEntryPoint() external payable",
            "function withdrawFromEntryPoint(uint256 amount) external",
            "function getEntryPointDepositInfo() external view returns (uint256 depositAmount, bool isStaked, uint256 stakeAmount, uint32 unstakeDelaySec)",

            // Trust management
            "function trustAccount(address account) external",
            "function untrustAccount(address account) external",
            "function trustFactory(address factory) external",
            "function untrustFactory(address factory) external",
            "function isAccountTrusted(address account) external view returns (bool)",
            "function isFactoryTrusted(address factory) external view returns (bool)",

            // Spending limits
            "function setSpendingLimit(address account, uint256 limit) external",
            "function setDefaultSpendingLimit(uint256 limit) external",
            "function getRemainingSpending(address account) external view returns (uint256)",

            // Stats
            "function getStats() external view returns (uint256 deposited, uint256 sponsored, uint256 contractBalance)",

            // Stake management
            "function addStake(uint32 unstakeDelay) external payable",
            "function unlockStake() external",
            "function withdrawStake(address payable withdrawAddress) external",

            // Emergency
            "function emergencyWithdraw() external",
            "function getBalance() external view returns (uint256)"
        ];

        // Cast to our interface
        const contract = new ethers.Contract(paymasterAddress, VPAYMASTER_ABI, provider);
        this.paymasterContract = contract as unknown as VPaymasterContract;
        this.signer = new ethers.Wallet(privateKey, provider);
    }

    /**
     * Validate UserOperation with VPaymaster
     */
    async validateUserOp(
        userOp: any,
        userOpHash: string,
        maxCost: bigint
    ): Promise<PaymasterValidation> {
        try {
            console.log('🔍 Validating with VPaymaster...');
            console.log(`   Paymaster: ${this.paymasterAddress}`);
            console.log(`   UserOp Hash: ${userOpHash}`);
            console.log(`   Max cost: ${ethers.formatEther(maxCost)} ETH`);

            const paymasterWithSigner = this.paymasterContract.connect(this.signer) as VPaymasterContract;

            // First check if sender is trusted
            const sender = userOp[0];
            const isTrusted = await this.isAccountTrusted(sender);

            if (!isTrusted) {
                console.log('⚠️ Account not trusted, checking factory...');

                const hasInitCode = userOp[2] && userOp[2] !== '0x';
                if (hasInitCode) {
                    const factory = this.extractFactoryFromInitCode(userOp[2]);
                    const isFactoryTrusted = await this.isFactoryTrusted(factory);

                    if (!isFactoryTrusted) {
                        return {
                            isValid: false,
                            error: 'Account and factory not trusted by paymaster'
                        };
                    }
                } else {
                    return {
                        isValid: false,
                        error: 'Account not trusted by paymaster'
                    };
                }
            }

            // Check remaining spending limit
            const remaining = await this.getRemainingSpending(sender);
            console.log(`   Remaining spending: ${ethers.formatEther(remaining)} ETH`);

            if (remaining < maxCost) {
                return {
                    isValid: false,
                    error: `Exceeds spending limit. Remaining: ${ethers.formatEther(remaining)} ETH, Needed: ${ethers.formatEther(maxCost)} ETH`
                };
            }

            // Call validatePaymasterUserOp with staticCall
            const result = await paymasterWithSigner.validatePaymasterUserOp.staticCall(
                userOp,
                userOpHash,
                maxCost
            );

            const [context, validationData] = result;

            console.log('✅ VPaymaster validation successful');
            console.log(`   Context length: ${context.length}`);

            return {
                isValid: true,
                context: context,
                validationData: validationData.toString()
            };

        } catch (error: any) {
            console.error('❌ VPaymaster validation failed:', error.message);

            if (error.message.includes('Account not trusted')) {
                return { isValid: false, error: 'AA34 account not trusted' };
            }
            if (error.message.includes('Exceeds spending limit')) {
                return { isValid: false, error: 'AA35 exceeds spending limit' };
            }
            if (error.message.includes('deposit')) {
                return { isValid: false, error: 'AA31 paymaster deposit too low' };
            }

            return {
                isValid: false,
                error: `Paymaster validation failed: ${error.message}`
            };
        }
    }

    /**
     * Execute post-operation
     */
    async postOp(
        mode: number,
        context: string,
        actualGasCost: bigint,
        actualGasPrice: bigint
    ): Promise<boolean> {
        try {
            console.log('🔧 Executing VPaymaster postOp...');
            console.log(`   Mode: ${mode}`);
            console.log(`   Gas cost: ${ethers.formatEther(actualGasCost)} ETH`);

            const paymasterWithSigner = this.paymasterContract.connect(this.signer) as VPaymasterContract;

            await paymasterWithSigner.postOp(
                mode,
                context,
                actualGasCost,
                actualGasPrice
            );

            console.log('✅ VPaymaster postOp successful');
            return true;

        } catch (error: any) {
            console.error('❌ VPaymaster postOp failed:', error.message);
            return false;
        }
    }

    /**
     * Check if account is trusted
     */
    async isAccountTrusted(account: string): Promise<boolean> {
        try {
            return await this.paymasterContract.isAccountTrusted(account);
        } catch {
            return false;
        }
    }

    /**
     * Check if factory is trusted
     */
    async isFactoryTrusted(factory: string): Promise<boolean> {
        try {
            return await this.paymasterContract.isFactoryTrusted(factory);
        } catch {
            return false;
        }
    }

    /**
     * Get remaining spending limit
     */
    async getRemainingSpending(account: string): Promise<bigint> {
        try {
            return await this.paymasterContract.getRemainingSpending(account);
        } catch {
            return 0n;
        }
    }

    /**
     * Trust an account
     */
    async trustAccount(account: string): Promise<boolean> {
        try {
            const paymasterWithSigner = this.paymasterContract.connect(this.signer) as VPaymasterContract;
            await paymasterWithSigner.trustAccount(account);
            console.log(`✅ Account ${account} trusted`);
            return true;
        } catch (error) {
            console.error('Failed to trust account:', error);
            return false;
        }
    }

    /**
     * Trust a factory
     */
    async trustFactory(factory: string): Promise<boolean> {
        try {
            const paymasterWithSigner = this.paymasterContract.connect(this.signer) as VPaymasterContract;
            await paymasterWithSigner.trustFactory(factory);
            console.log(`✅ Factory ${factory} trusted`);
            return true;
        } catch (error) {
            console.error('Failed to trust factory:', error);
            return false;
        }
    }

    /**
     * Get paymaster stats
     */
    async getStats(): Promise<{
        deposited: bigint;
        sponsored: bigint;
        contractBalance: bigint;
    }> {
        try {
            const result = await this.paymasterContract.getStats();
            return {
                deposited: result[0],
                sponsored: result[1],
                contractBalance: result[2]
            };
        } catch {
            return { deposited: 0n, sponsored: 0n, contractBalance: 0n };
        }
    }

    /**
     * Get EntryPoint deposit info
     */
    async getEntryPointDepositInfo(): Promise<{
        depositAmount: bigint;
        isStaked: boolean;
        stakeAmount: bigint;
        unstakeDelaySec: number;
    }> {
        try {
            const result = await this.paymasterContract.getEntryPointDepositInfo();
            return {
                depositAmount: result[0],
                isStaked: result[1],
                stakeAmount: result[2],
                unstakeDelaySec: result[3]
            };
        } catch {
            return { depositAmount: 0n, isStaked: false, stakeAmount: 0n, unstakeDelaySec: 0 };
        }
    }

    /**
     * Deposit to paymaster
     */
    async depositToEntryPoint(amount: bigint): Promise<boolean> {
        try {
            console.log(`💸 Depositing ${ethers.formatEther(amount)} ETH to VPaymaster...`);

            const paymasterWithSigner = this.paymasterContract.connect(this.signer) as VPaymasterContract;
            const tx = await paymasterWithSigner.depositToEntryPoint({
                value: amount
            });

            await tx.wait();
            console.log('✅ VPaymaster deposit successful');
            return true;

        } catch (error: any) {
            console.error('❌ VPaymaster deposit failed:', error.message);
            return false;
        }
    }

    /**
     * Format paymasterAndData for VPaymaster
     */
    formatPaymasterAndData(userOp: any, signature: string = '0x'): string {
        const paymasterAddress = this.paymasterAddress.slice(2);
        const verificationGasLimit = '00000000000000000000000000000000000000000000000000000000000f4240';
        const postOpGasLimit = '00000000000000000000000000000000000000000000000000000000000f4240';

        return '0x' +
            paymasterAddress.padStart(40, '0') +
            verificationGasLimit +
            postOpGasLimit +
            signature.slice(2);
    }

    /**
     * Extract factory address from initCode
     */
    private extractFactoryFromInitCode(initCode: string): string {
        if (!initCode || initCode === '0x' || initCode.length < 42) {
            return ethers.ZeroAddress;
        }
        return '0x' + initCode.slice(2, 42);
    }

    /**
     * Parse paymaster data from paymasterAndData field
     */
    parsePaymasterAndData(paymasterAndData: string): {
        address: string;
        verificationGasLimit: bigint;
        postOpGasLimit: bigint;
        signature: string;
    } {
        if (!paymasterAndData || paymasterAndData === '0x') {
            return {
                address: ethers.ZeroAddress,
                verificationGasLimit: 0n,
                postOpGasLimit: 0n,
                signature: '0x'
            };
        }

        const data = paymasterAndData.slice(2);

        return {
            address: '0x' + data.slice(0, 40),
            verificationGasLimit: BigInt('0x' + data.slice(40, 104)),
            postOpGasLimit: BigInt('0x' + data.slice(104, 168)),
            signature: '0x' + data.slice(168)
        };
    }
}