// src/types/index.ts
import { ethers } from 'ethers';

// ====================== ENTRYPOINT v0.8.28 CONSTANTS (CORRECTED) ======================
export const ENTRYPOINT_CONSTANTS = {
    // From EntryPoint.sol (EXACT values)
    INNER_GAS_OVERHEAD: 10000n,
    UNUSED_GAS_PENALTY_PERCENT: 10n,
    PENALTY_GAS_THRESHOLD: 40000n,

    // Paymaster gas limits (CORRECTED - much lower)
    PAYMASTER_VERIFICATION_GAS_LIMIT: 50000n,   // 50K gas (was 1M - too high)
    PAYMASTER_POST_OP_GAS_LIMIT: 20000n,        // 20K gas (was 1M - too high)
    MIN_INITCODE_SIZE: 20,                     // bytes (factory address)

    // Sonic Testnet requirements (CORRECTED)
    SONIC_MIN_BASE_FEE: 50000000000n,          // 50 Gwei
    SONIC_PRIORITY_FEE: 2000000000n,           // 2 Gwei (not 1 wei)
    SONIC_BUFFER_PERCENT: 110n,                // 10% buffer (110/100)
    SONIC_CHAIN_ID: 14601n,
    SONIC_MIN_TOTAL_GAS_PRICE: 55000000000n,   // 55 Gwei TOTAL minimum

    // Gas limits based on EntryPoint v0.8.28 actual usage
    MIN_CALL_GAS_LIMIT: 21000n,               // Minimum for simple transfer
    MIN_VERIFICATION_GAS_LIMIT: 100000n,      // 100K gas for validation
    MIN_PRE_VERIFICATION_GAS: 21000n,         // Base transaction gas
    BASE_TRANSACTION_GAS: 21000n,             // Ethereum base tx gas

    // Bundle limits (Sonic has 30M gas limit)
    MAX_BUNDLE_GAS: 25000000n,                 // 25M (leave 5M buffer)
    MAX_OPS_PER_BUNDLE: 8,                     // Conservative limit
};

// ====================== ENTRYPOINT v0.8.28 TYPES ======================

// Packed format exactly as EntryPoint expects
export interface PackedUserOperation {
    sender: string;
    nonce: bigint;                      // EntryPoint expects uint256 (bigint)
    initCode: string;
    callData: string;
    accountGasLimits: string;           // bytes32: (verificationGasLimit << 128) | callGasLimit
    preVerificationGas: bigint;         // EntryPoint expects uint256 (bigint)
    gasFees: string;                    // bytes32: (maxPriorityFeePerGas << 128) | maxFeePerGas
    paymasterAndData: string;           // address + verificationGasLimit (uint64) + postOpGasLimit (uint64) + data
    signature: string;
}

// Complete UserOperation with all EntryPoint fields
export interface UserOperation {
    // Core fields
    sender: string;
    nonce: string;                      // String for JSON, converted to bigint for EntryPoint

    // Code deployment
    initCode?: string;
    isEip7702?: boolean;
    delegateAddress?: string;           // For EIP-7702

    // Execution
    callData?: string;
    callGasLimit: string;

    // Validation
    verificationGasLimit: string;
    preVerificationGas: string;

    // Gas fees
    maxFeePerGas: string;
    maxPriorityFeePerGas: string;

    // Paymaster
    paymasterAndData?: string;
    paymaster?: string;
    paymasterVerificationGasLimit?: string;
    paymasterPostOpGasLimit?: string;
    paymasterData?: string;

    // ✅ ADDED: Missing packed fields for TypeScript
    accountGasLimits?: string;
    gasFees?: string;

    // Signature
    signature: string;

    // Status tracking
    userOpHash?: string;
    status?: 'pending' | 'submitted' | 'confirmed' | 'failed' | 'rejected';
    submittedAt?: Date;
    confirmedAt?: Date;
    txHash?: string;
    gasUsed?: string;
    gasCost?: string;
    blockNumber?: number;
    errorMessage?: string;
    validationData?: string;
}

// ✅ ADDED: GasEstimate interface for UserOperationValidator
export interface GasEstimate {
    callGasLimit: bigint;
    verificationGasLimit: bigint;
    preVerificationGas: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;

    // ✅ ADDED: Missing optional fields
    paymasterVerificationGasLimit?: bigint;
    paymasterPostOpGasLimit?: bigint;
    totalEstimate?: bigint;
    note?: string;
}

// EntryPoint validation result structure
export interface ValidationResult {
    returnInfo: {
        preOpGas: string;
        prefund: string;
        sigFailed: boolean;
        validAfter: string;
        validUntil: string;
        paymasterContext: string;
    };
    sender: string;
    aggregator: string;
    missingAccountFunds: string;
}

// Paymaster data structure (as stored in paymasterAndData)
export interface PaymasterData {
    address: string;
    verificationGasLimit: string;  // uint64 packed
    postOpGasLimit: string;        // uint64 packed
    data?: string;
}

// ====================== GAS CALCULATION HELPERS ======================

export function calculateEffectiveGasPrice(
    maxFeePerGas: bigint,
    maxPriorityFeePerGas: bigint,
    baseFee: bigint
): bigint {
    // EntryPoint formula: min(maxFeePerGas, maxPriorityFeePerGas + block.basefee)
    const priorityPlusBase = maxPriorityFeePerGas + baseFee;
    return maxFeePerGas < priorityPlusBase ? maxFeePerGas : priorityPlusBase;
}

export function calculateRequiredPrefund(
    userOp: UserOperation,
    gasPrice: bigint
): bigint {
    const verificationGas = BigInt(userOp.verificationGasLimit || '0');
    const callGas = BigInt(userOp.callGasLimit || '0');
    const preVerificationGas = BigInt(userOp.preVerificationGas || '0');

    // Add paymaster gas if present
    let paymasterVerificationGas = 0n;
    let paymasterPostOpGas = 0n;
    if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
        paymasterVerificationGas = BigInt(userOp.paymasterVerificationGasLimit || ENTRYPOINT_CONSTANTS.PAYMASTER_VERIFICATION_GAS_LIMIT.toString());
        paymasterPostOpGas = BigInt(userOp.paymasterPostOpGasLimit || ENTRYPOINT_CONSTANTS.PAYMASTER_POST_OP_GAS_LIMIT.toString());
    }

    const totalGas = verificationGas + callGas + preVerificationGas +
                     paymasterVerificationGas + paymasterPostOpGas;

    // EntryPoint charges 10% penalty for unused gas above threshold
    const penaltyThreshold = ENTRYPOINT_CONSTANTS.PENALTY_GAS_THRESHOLD;
    if (totalGas > penaltyThreshold) {
        const penalty = (totalGas * ENTRYPOINT_CONSTANTS.UNUSED_GAS_PENALTY_PERCENT) / 100n;
        return (totalGas + penalty) * gasPrice;
    }

    return totalGas * gasPrice;
}

// ====================== PACKING/UNPACKING (CORRECTED) ======================

export function packUserOp(userOp: UserOperation): PackedUserOperation {
    // Convert string fields to bigint for EntryPoint
    const nonce = BigInt(userOp.nonce);
    const preVerificationGas = BigInt(userOp.preVerificationGas);

    // Pack gas limits: verificationGasLimit (high 128) | callGasLimit (low 128)
    const verificationGas = BigInt(userOp.verificationGasLimit);
    const callGas = BigInt(userOp.callGasLimit);

    // ✅ CORRECT: Ensure values fit in 128 bits
    if (verificationGas >= (1n << 128n)) {
        throw new Error(`verificationGasLimit too large: ${verificationGas} (max ${(1n << 128n) - 1n})`);
    }
    if (callGas >= (1n << 128n)) {
        throw new Error(`callGasLimit too large: ${callGas} (max ${(1n << 128n) - 1n})`);
    }

    const accountGasLimits = (verificationGas << 128n) | callGas;

    // Pack gas fees: maxPriorityFeePerGas (high 128) | maxFeePerGas (low 128)
    const maxPriorityFeePerGas = BigInt(userOp.maxPriorityFeePerGas);
    const maxFeePerGas = BigInt(userOp.maxFeePerGas);

    if (maxPriorityFeePerGas >= (1n << 128n)) {
        throw new Error(`maxPriorityFeePerGas too large: ${maxPriorityFeePerGas} (max ${(1n << 128n) - 1n})`);
    }
    if (maxFeePerGas >= (1n << 128n)) {
        throw new Error(`maxFeePerGas too large: ${maxFeePerGas} (max ${(1n << 128n) - 1n})`);
    }

    const gasFees = (maxPriorityFeePerGas << 128n) | maxFeePerGas;

    // Format paymaster data correctly
    let paymasterAndData = '0x';
    if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
        // Use provided paymasterAndData
        paymasterAndData = userOp.paymasterAndData;
    } else if (userOp.paymaster && userOp.paymaster !== '0x') {
        // Format: address (20 bytes) + verificationGasLimit (uint64) + postOpGasLimit (uint64) + data
        const addressHex = userOp.paymaster.slice(2).toLowerCase();

        // Paymaster gas limits are uint64 (64 bits)
        const verificationGasLimit = BigInt(userOp.paymasterVerificationGasLimit || ENTRYPOINT_CONSTANTS.PAYMASTER_VERIFICATION_GAS_LIMIT.toString());
        const postOpGasLimit = BigInt(userOp.paymasterPostOpGasLimit || ENTRYPOINT_CONSTANTS.PAYMASTER_POST_OP_GAS_LIMIT.toString());

        if (verificationGasLimit >= (1n << 64n)) {
            throw new Error(`paymasterVerificationGasLimit too large: ${verificationGasLimit} (max ${(1n << 64n) - 1n})`);
        }
        if (postOpGasLimit >= (1n << 64n)) {
            throw new Error(`paymasterPostOpGasLimit too large: ${postOpGasLimit} (max ${(1n << 64n) - 1n})`);
        }

        const verificationHex = verificationGasLimit.toString(16).padStart(16, '0');
        const postOpHex = postOpGasLimit.toString(16).padStart(16, '0');

        let extraData = '';
        if (userOp.paymasterData && userOp.paymasterData !== '0x') {
            extraData = userOp.paymasterData.slice(2);
        }

        paymasterAndData = '0x' + addressHex + verificationHex + postOpHex + extraData;
    }

    // Handle EIP-7702 initCode format
    let initCode = userOp.initCode || '0x';
    if (userOp.isEip7702 && userOp.delegateAddress) {
        // EIP-7702 format: [delegateAddress (20 bytes)][delegateCallData]
        const delegateHex = userOp.delegateAddress.slice(2).toLowerCase();
        const callDataHex = (userOp.callData || '0x').slice(2);
        initCode = '0x' + delegateHex + callDataHex;
    }

    return {
        sender: userOp.sender.toLowerCase(),
        nonce,                          // bigint for EntryPoint
        initCode,
        callData: userOp.callData || '0x',
        accountGasLimits: '0x' + accountGasLimits.toString(16).padStart(64, '0'), // bytes32
        preVerificationGas,             // bigint for EntryPoint
        gasFees: '0x' + gasFees.toString(16).padStart(64, '0'), // bytes32
        paymasterAndData,
        signature: userOp.signature
    };
}

export function unpackUserOp(packed: PackedUserOperation): UserOperation {
    const accountGasLimits = BigInt(packed.accountGasLimits);
    const verificationGasLimit = (accountGasLimits >> 128n).toString();
    const callGasLimit = (accountGasLimits & ((1n << 128n) - 1n)).toString();

    const gasFees = BigInt(packed.gasFees);
    const maxPriorityFeePerGas = (gasFees >> 128n).toString();
    const maxFeePerGas = (gasFees & ((1n << 128n) - 1n)).toString();

    // Extract paymaster data if present
    let paymaster: string | undefined;
    let paymasterVerificationGasLimit: string | undefined;
    let paymasterPostOpGasLimit: string | undefined;
    let paymasterData: string | undefined;

    if (packed.paymasterAndData && packed.paymasterAndData !== '0x') {
        const paymasterDataParsed = parsePaymasterData(packed.paymasterAndData);
        paymaster = paymasterDataParsed.address;
        paymasterVerificationGasLimit = paymasterDataParsed.verificationGasLimit;
        paymasterPostOpGasLimit = paymasterDataParsed.postOpGasLimit;
        paymasterData = paymasterDataParsed.data;
    }

    // Check for EIP-7702 initCode
    let isEip7702 = false;
    let delegateAddress: string | undefined;
    let callData = packed.callData;

    if (packed.initCode && packed.initCode !== '0x' && packed.initCode.length > 42) {
        // Check if it's EIP-7702 format: [20-byte address][calldata]
        const initCodeHex = packed.initCode.slice(2);
        if (initCodeHex.length >= 40) {
            delegateAddress = '0x' + initCodeHex.slice(0, 40);
            const delegateCallData = '0x' + initCodeHex.slice(40);
            if (delegateCallData !== '0x') {
                isEip7702 = true;
                callData = delegateCallData;
            }
        }
    }

    return {
        sender: packed.sender,
        nonce: packed.nonce.toString(), // Convert back to string for JSON
        initCode: packed.initCode !== '0x' ? packed.initCode : undefined,
        isEip7702,
        delegateAddress,
        callData: callData !== '0x' ? callData : undefined,
        callGasLimit,
        verificationGasLimit,
        preVerificationGas: packed.preVerificationGas.toString(), // Convert back to string
        maxFeePerGas,
        maxPriorityFeePerGas,
        paymasterAndData: packed.paymasterAndData !== '0x' ? packed.paymasterAndData : undefined,
        paymaster,
        paymasterVerificationGasLimit,
        paymasterPostOpGasLimit,
        paymasterData,
        signature: packed.signature
    };
}

export function formatPaymasterData(data: PaymasterData): string {
    const address = data.address.startsWith('0x') ? data.address.slice(2) : data.address;

    // Paymaster gas limits are uint64 (16 hex chars)
    const verificationGasLimit = BigInt(data.verificationGasLimit).toString(16).padStart(16, '0');
    const postOpGasLimit = BigInt(data.postOpGasLimit).toString(16).padStart(16, '0');

    const extraData = data.data && data.data !== '0x' ? data.data.slice(2) : '';

    return '0x' + address + verificationGasLimit + postOpGasLimit + extraData;
}

export function parsePaymasterData(paymasterAndData: string): PaymasterData {
    if (!paymasterAndData.startsWith('0x')) {
        throw new Error('Invalid paymasterAndData: must start with 0x');
    }

    const data = paymasterAndData.slice(2);

    if (data.length < 40) {
        throw new Error('Invalid paymasterAndData: too short for address (need at least 40 hex chars)');
    }

    const address = '0x' + data.slice(0, 40);

    if (data.length >= 72) {
        // Has gas limits (address(20) + uint64(8) + uint64(8) = 36 bytes = 72 hex chars)
        const verificationGasLimit = '0x' + data.slice(40, 56);
        const postOpGasLimit = '0x' + data.slice(56, 72);
        const extraData = data.length > 72 ? '0x' + data.slice(72) : '0x';

        return {
            address,
            verificationGasLimit: BigInt(verificationGasLimit).toString(),
            postOpGasLimit: BigInt(postOpGasLimit).toString(),
            data: extraData
        };
    }

    return {
        address,
        verificationGasLimit: ENTRYPOINT_CONSTANTS.PAYMASTER_VERIFICATION_GAS_LIMIT.toString(),
        postOpGasLimit: ENTRYPOINT_CONSTANTS.PAYMASTER_POST_OP_GAS_LIMIT.toString(),
        data: '0x'
    };
}

// ====================== VALIDATION (WITH EIP-7702 SUPPORT) ======================

export function validateUserOp(userOp: UserOperation, chainId: bigint = ENTRYPOINT_CONSTANTS.SONIC_CHAIN_ID): {
    isValid: boolean;
    errors: string[];
    warnings: string[];
} {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Basic field validation
    if (!userOp.sender || !ethers.isAddress(userOp.sender)) {
        errors.push(`Invalid sender address: ${userOp.sender}`);
    }

    if (!userOp.signature || userOp.signature === '0x' || userOp.signature.length < 132) {
        warnings.push(`Signature may be too short: length ${userOp.signature?.length || 0}, expected at least 132 chars (65 bytes)`);
    }

    // Gas field validation (must be <= 120 bits per EntryPoint requirement)
    const maxUint120 = (1n << 120n) - 1n;

    const gasFields = [
        { name: 'callGasLimit', value: BigInt(userOp.callGasLimit || '0') },
        { name: 'verificationGasLimit', value: BigInt(userOp.verificationGasLimit || '0') },
        { name: 'preVerificationGas', value: BigInt(userOp.preVerificationGas || '0') },
        { name: 'maxFeePerGas', value: BigInt(userOp.maxFeePerGas || '0') },
        { name: 'maxPriorityFeePerGas', value: BigInt(userOp.maxPriorityFeePerGas || '0') }
    ];

    for (const field of gasFields) {
        if (field.value > maxUint120) {
            errors.push(`${field.name} ${field.value} exceeds 120 bits (max: ${maxUint120})`);
        }
    }

    // Sonic-specific validation
    if (chainId === ENTRYPOINT_CONSTANTS.SONIC_CHAIN_ID) {
        const sonicMinTotal = ENTRYPOINT_CONSTANTS.SONIC_MIN_TOTAL_GAS_PRICE;

        const maxFee = BigInt(userOp.maxFeePerGas || '0');

        // Check minimum gas price
        if (maxFee < sonicMinTotal) {
            warnings.push(`Gas price may be too low for Sonic. Minimum recommended: ${ethers.formatUnits(sonicMinTotal, 'gwei')} gwei (current: ${ethers.formatUnits(maxFee, 'gwei')} gwei)`);
        }

        // Check gas limits meet minimums
        const callGas = BigInt(userOp.callGasLimit || '0');
        if (callGas < ENTRYPOINT_CONSTANTS.MIN_CALL_GAS_LIMIT) {
            warnings.push(`callGasLimit ${callGas} is low for Sonic. Recommended minimum: ${ENTRYPOINT_CONSTANTS.MIN_CALL_GAS_LIMIT}`);
        }

        const verificationGas = BigInt(userOp.verificationGasLimit || '0');
        if (verificationGas < ENTRYPOINT_CONSTANTS.MIN_VERIFICATION_GAS_LIMIT) {
            warnings.push(`verificationGasLimit ${verificationGas} is low for Sonic. Recommended minimum: ${ENTRYPOINT_CONSTANTS.MIN_VERIFICATION_GAS_LIMIT}`);
        }
    }

    // Paymaster validation
    if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
        try {
            parsePaymasterData(userOp.paymasterAndData);
        } catch (error: any) {
            errors.push(`Invalid paymasterAndData format: ${error.message}`);
        }
    }

    // EIP-7702 validation
    if (userOp.isEip7702 && userOp.delegateAddress) {
        if (!ethers.isAddress(userOp.delegateAddress)) {
            errors.push(`Invalid EIP-7702 delegate address: ${userOp.delegateAddress}`);
        }
        if (!userOp.callData || userOp.callData === '0x') {
            warnings.push('EIP-7702 operation has no callData');
        }
    }

    // Nonce validation (must fit in 256 bits)
    try {
        const nonce = BigInt(userOp.nonce || '0');
        if (nonce >= (1n << 256n)) {
            errors.push(`Nonce ${nonce} exceeds 256 bits`);
        }

        // Nonce structure: [192-bit key][64-bit sequence]
        const key = nonce >> 64n;
        const sequence = nonce & ((1n << 64n) - 1n);

        if (key >= (1n << 192n)) {
            warnings.push(`Nonce key ${key} may be too large`);
        }
    } catch {
        errors.push(`Invalid nonce format: ${userOp.nonce}`);
    }

    return {
        isValid: errors.length === 0,
        errors,
        warnings
    };
}

// ====================== GAS ESTIMATION ======================

export function estimateUserOpGas(userOp: UserOperation, hasPaymaster: boolean = false): {
    callGasLimit: string;
    verificationGasLimit: string;
    preVerificationGas: string;
    paymasterVerificationGasLimit?: string;
    paymasterPostOpGasLimit?: string;
} {
    const baseEstimate = {
        callGasLimit: ENTRYPOINT_CONSTANTS.MIN_CALL_GAS_LIMIT.toString(),
        verificationGasLimit: ENTRYPOINT_CONSTANTS.MIN_VERIFICATION_GAS_LIMIT.toString(),
        preVerificationGas: ENTRYPOINT_CONSTANTS.MIN_PRE_VERIFICATION_GAS.toString()
    };

    // Add extra for call data
    if (userOp.callData && userOp.callData !== '0x') {
        const callDataLength = (userOp.callData.length - 2) / 2;
        const dataGas = BigInt(callDataLength) * 16n; // 16 gas per non-zero byte (approx)
        baseEstimate.callGasLimit = (ENTRYPOINT_CONSTANTS.MIN_CALL_GAS_LIMIT + dataGas).toString();
    }

    // Add extra for initCode (account deployment)
    if (userOp.initCode && userOp.initCode !== '0x') {
        baseEstimate.verificationGasLimit = (ENTRYPOINT_CONSTANTS.MIN_VERIFICATION_GAS_LIMIT * 2n).toString();
    }

    if (hasPaymaster) {
        return {
            ...baseEstimate,
            paymasterVerificationGasLimit: ENTRYPOINT_CONSTANTS.PAYMASTER_VERIFICATION_GAS_LIMIT.toString(),
            paymasterPostOpGasLimit: ENTRYPOINT_CONSTANTS.PAYMASTER_POST_OP_GAS_LIMIT.toString()
        };
    }

    return baseEstimate;
}

export function calculateBundleGas(userOps: UserOperation[]): {
    totalGas: bigint;
    perOpGas: bigint[];
    needsPenaltyBuffer: boolean;
    isWithinLimit: boolean;
} {
    let totalGas = ENTRYPOINT_CONSTANTS.BASE_TRANSACTION_GAS;
    const perOpGas: bigint[] = [];

    for (const userOp of userOps) {
        const callGas = BigInt(userOp.callGasLimit || '0');
        const verificationGas = BigInt(userOp.verificationGasLimit || '0');
        const preVerificationGas = BigInt(userOp.preVerificationGas || '0');

        // EntryPoint's 63/64 rule: need enough gas for inner execution
        let postOpGas = 0n;
        if (userOp.paymasterAndData && userOp.paymasterAndData !== '0x') {
            postOpGas = BigInt(userOp.paymasterPostOpGasLimit || ENTRYPOINT_CONSTANTS.PAYMASTER_POST_OP_GAS_LIMIT.toString());
        }

        const innerRequired = callGas + postOpGas + ENTRYPOINT_CONSTANTS.INNER_GAS_OVERHEAD;
        const entryPointOverhead = (innerRequired * 64n) / 63n;

        const opGas = verificationGas + preVerificationGas + entryPointOverhead;
        perOpGas.push(opGas);
        totalGas += opGas;
    }

    // Check if we need penalty buffer (any op has unused gas > threshold)
    const needsPenaltyBuffer = perOpGas.some(gas =>
        gas > ENTRYPOINT_CONSTANTS.PENALTY_GAS_THRESHOLD
    );

    // Note: EntryPoint applies penalty AFTER execution, not before
    // This flag just indicates potential penalty

    const isWithinLimit = totalGas <= ENTRYPOINT_CONSTANTS.MAX_BUNDLE_GAS;

    return { totalGas, perOpGas, needsPenaltyBuffer, isWithinLimit };
}

// ====================== ERROR CODES ======================

export const ENTRYPOINT_ERROR_CODES = {
    // Account errors (AA2x)
    'AA10': 'sender already constructed',
    'AA11': 'initCode failed or OOG',
    'AA12': 'initCode must return sender',
    'AA13': 'initCode must create sender',
    'AA14': 'initCode must create sender',
    'AA15': 'initCode must create sender',
    'AA20': 'account not deployed',
    'AA21': 'didn\'t pay prefund',
    'AA22': 'expired or not due',
    'AA23': 'reverted (validation)',
    'AA24': 'signature error',
    'AA25': 'invalid account nonce',
    'AA26': 'over verificationGasLimit',

    // Paymaster errors (AA3x)
    'AA30': 'paymaster generic error',
    'AA31': 'paymaster deposit too low',
    'AA32': 'paymaster expired or not due',
    'AA33': 'paymaster reverted',
    'AA34': 'paymaster signature error',
    'AA36': 'over paymasterVerificationGasLimit',

    // EntryPoint errors (AA9x)
    'AA90': 'invalid beneficiary',
    'AA91': 'failed send to beneficiary',
    'AA93': 'invalid paymasterAndData',
    'AA94': 'gas values overflow',
    'AA95': 'out of gas',
    'AA98': 'invalid paymaster',
    'AA99': 'initCode too small',

    // Internal revert codes
    'INNER_OUT_OF_GAS': '0xdeaddead',
    'INNER_REVERT_LOW_PREFUND': '0xdeadaa51'
} as const;

export type EntryPointErrorCode = keyof typeof ENTRYPOINT_ERROR_CODES;

// ====================== CONTRACT ADDRESSES ======================

export const SONIC_CONTRACTS = {
    ENTRY_POINT: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
    ACCOUNT_FACTORY: '0x9047b06D571a07289851bD4b8DFE60B53AbFBFaE',
    NICKNAME_REGISTRY: '0xf3cd1115baf8F1825EFa6684fD23664d8d6F22bF',
    PAYMASTER: '0x8EF70aC061Fd9AaE38Ac4e0Aabb5DBe5F99c0Eb7',
    CREATOR_REGISTRY: '0xcE15C8A3AE043F3137608eb09BC1F6832Cb4F352'
} as const;