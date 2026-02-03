// src/mempool/MempoolManager.ts - COMPLETE VERSION
import { UserOperation } from '../types';
import { DatabaseManager } from '../database/DatabaseManager';

export class MempoolManager {
    private db: DatabaseManager;
    private inMemoryMempool: Map<string, UserOperation> = new Map();
    private senderNonces: Map<string, Set<string>> = new Map();
    private pendingOps: Array<{
        hash: string;
        status: string;
        bundledAt: string;
        transactionHash?: string;
        entryPoint?: string;
        maxFeePerGas?: bigint;
        effectiveGasPrice?: bigint;
    }> = [];
    private historyOps: Array<{
        hash: string;
        status: string;
        bundledAt: string;
        transactionHash?: string;
        entryPoint?: string;
    }> = [];

    constructor(databaseManager: DatabaseManager) {
        this.db = databaseManager;
        this.loadFromDatabase();
    }

    private async loadFromDatabase(): Promise<void> {
        try {
            const pendingOps = await this.db.getPendingUserOperations();

            for (const op of pendingOps) {
                const userOp: UserOperation = {
                    sender: op.sender,
                    nonce: op.nonce,
                    initCode: op.init_code || '0x',
                    callData: op.call_data,
                    callGasLimit: op.call_gas_limit,
                    verificationGasLimit: op.verification_gas_limit,
                    preVerificationGas: op.pre_verification_gas,
                    maxFeePerGas: op.max_fee_per_gas,
                    maxPriorityFeePerGas: op.max_priority_fee_per_gas,
                    paymasterAndData: op.paymaster_and_data || '0x',
                    signature: op.signature,
                    status: 'pending'
                };

                this.inMemoryMempool.set(op.user_op_hash, userOp);

                // Track nonces
                const sender = userOp.sender.toLowerCase();
                const nonces = this.senderNonces.get(sender) || new Set();
                nonces.add(userOp.nonce);
                this.senderNonces.set(sender, nonces);

                // Add to pending tracking with gas price info
                const maxFeePerGas = BigInt(userOp.maxFeePerGas || '0');
                this.pendingOps.push({
                    hash: op.user_op_hash,
                    status: 'pending',
                    bundledAt: new Date().toISOString(),
                    entryPoint: op.entry_point,
                    maxFeePerGas
                });
            }

            console.log(`Loaded ${pendingOps.length} pending UserOperations from database`);
        } catch (error) {
            console.error('Failed to load mempool from database:', error);
        }
    }

    async add(userOp: UserOperation, userOpHash: string, entryPoint?: string): Promise<void> {
        const sender = userOp.sender.toLowerCase();

        // Check for duplicates
        if (this.inMemoryMempool.has(userOpHash)) {
            throw new Error('UserOperation already in mempool');
        }

        // Check nonce conflicts
        const existingNonces = this.senderNonces.get(sender);
        if (existingNonces?.has(userOp.nonce)) {
            throw new Error(`Nonce ${userOp.nonce} already used by sender ${sender}`);
        }

        // Add to in-memory cache
        this.inMemoryMempool.set(userOpHash, userOp);

        // Update nonce tracking
        const nonces = existingNonces || new Set();
        nonces.add(userOp.nonce);
        this.senderNonces.set(sender, nonces);

        // Add to pending tracking with gas price info
        const maxFeePerGas = BigInt(userOp.maxFeePerGas || '0');
        this.pendingOps.push({
            hash: userOpHash,
            status: 'pending',
            bundledAt: new Date().toISOString(),
            entryPoint,
            maxFeePerGas
        });

        // Persist to database
        await this.db.saveUserOperation(userOp, userOpHash);
    }

    // ✅ ADD THIS METHOD - Required by SendUserOperationMethod
    async addUserOperation(userOp: UserOperation, userOpHash: string, entryPoint: string): Promise<void> {
        await this.add(userOp, userOpHash, entryPoint);
    }

    /**
     * Get all UserOperations sorted by effective gas price (descending)
     */
    getAllSortedByGasPrice(baseFee: bigint): UserOperation[] {
        const userOps = Array.from(this.inMemoryMempool.values());

        // Sort by potential profitability
        return userOps.sort((a, b) => {
            const aMaxFee = BigInt(a.maxFeePerGas);
            const bMaxFee = BigInt(b.maxFeePerGas);
            const aPriority = BigInt(a.maxPriorityFeePerGas);
            const bPriority = BigInt(b.maxPriorityFeePerGas);

            // Calculate effective gas price (EntryPoint formula)
            const aEffective = aMaxFee < (aPriority + baseFee) ? aMaxFee : aPriority + baseFee;
            const bEffective = bMaxFee < (bPriority + baseFee) ? bMaxFee : bPriority + baseFee;

            // Sort descending
            if (bEffective > aEffective) return 1;
            if (bEffective < aEffective) return -1;
            return 0;
        });
    }

    /**
     * Get UserOperations that are ready for bundling
     */
    getReadyForBundling(baseFee: bigint, maxOps: number = 10): UserOperation[] {
        const sorted = this.getAllSortedByGasPrice(baseFee);

        // Filter out ops with insufficient gas price
        const minGasPrice = BigInt('55000000000'); // 55 gwei minimum for Sonic
        const readyOps = sorted.filter(op => {
            const maxFee = BigInt(op.maxFeePerGas);
            const priority = BigInt(op.maxPriorityFeePerGas);
            const effective = maxFee < (priority + baseFee) ? maxFee : priority + baseFee;
            return effective >= minGasPrice;
        });

        return readyOps.slice(0, maxOps);
    }

    get(userOpHash: string): UserOperation | undefined {
        return this.inMemoryMempool.get(userOpHash);
    }

    async remove(userOpHash: string): Promise<void> {
        const userOp = this.inMemoryMempool.get(userOpHash);
        if (userOp) {
            // Remove from in-memory cache
            this.inMemoryMempool.delete(userOpHash);

            const sender = userOp.sender.toLowerCase();
            const nonces = this.senderNonces.get(sender);
            if (nonces) {
                nonces.delete(userOp.nonce);
                if (nonces.size === 0) {
                    this.senderNonces.delete(sender);
                }
            }

            // Update pending ops status
            this.updateUserOpStatus(userOpHash, 'removed');

            // Update database status
            await this.db.updateUserOperationStatus(userOpHash, 'removed');
        }
    }

    async markAsSubmitted(userOpHash: string, txHash: string): Promise<void> {
        // Update pending ops status
        this.updateUserOpStatus(userOpHash, 'bundled', txHash);

        // Update database
        await this.db.updateUserOperationStatus(userOpHash, 'submitted', txHash);
    }

    async markAsConfirmed(userOpHash: string, gasUsed: string, gasCost: string): Promise<void> {
        // Update database status
        await this.db.updateUserOperationStatus(
            userOpHash,
            'confirmed',
            undefined,
            gasUsed,
            gasCost
        );

        // Update pending ops status
        this.updateUserOpStatus(userOpHash, 'confirmed');

        // Remove from in-memory cache after confirmation
        this.inMemoryMempool.delete(userOpHash);

        const userOp = this.inMemoryMempool.get(userOpHash);
        if (userOp) {
            const sender = userOp.sender.toLowerCase();
            const nonces = this.senderNonces.get(sender);
            if (nonces) {
                nonces.delete(userOp.nonce);
            }
        }
    }

    async markAsFailed(userOpHash: string, errorMessage: string): Promise<void> {
        // Update database status
        await this.db.updateUserOperationStatus(
            userOpHash,
            'failed',
            undefined,
            undefined,
            undefined,
            errorMessage
        );

        // Update pending ops status
        this.updateUserOpStatus(userOpHash, 'failed');

        // Remove from in-memory cache
        this.inMemoryMempool.delete(userOpHash);
    }

    getAll(): UserOperation[] {
        return Array.from(this.inMemoryMempool.values());
    }

    getBySender(sender: string): UserOperation[] {
        const senderLower = sender.toLowerCase();
        return Array.from(this.inMemoryMempool.values())
            .filter(op => op.sender.toLowerCase() === senderLower);
    }

    getPendingUserOperations(entryPoint?: string): any[] {
        // Filter by entry point if specified
        const filtered = entryPoint
            ? this.pendingOps.filter(op => op.entryPoint === entryPoint)
            : this.pendingOps;

        // Return only pending ops
        return filtered.filter(op => op.status === 'pending')
            .map(pendingOp => {
                const userOp = this.inMemoryMempool.get(pendingOp.hash);
                if (userOp) {
                    return {
                        ...userOp,
                        userOpHash: pendingOp.hash,
                        status: pendingOp.status,
                        bundledAt: pendingOp.bundledAt,
                        transactionHash: pendingOp.transactionHash,
                        entryPoint: pendingOp.entryPoint
                    };
                }
                return null;
            })
            .filter(op => op !== null);
    }

    getPendingCount(): number {
        return this.pendingOps.filter(op => op.status === 'pending').length;
    }

    getStatsByEntryPoint(): Record<string, number> {
        const stats: Record<string, number> = {};

        this.pendingOps.forEach(op => {
            if (op.status === 'pending' && op.entryPoint) {
                stats[op.entryPoint] = (stats[op.entryPoint] || 0) + 1;
            }
        });

        return stats;
    }

    updateUserOpStatus(hash: string, status: string, txHash?: string): boolean {
        const opIndex = this.pendingOps.findIndex(op => op.hash === hash);

        if (opIndex === -1) {
            return false;
        }

        this.pendingOps[opIndex].status = status;
        this.pendingOps[opIndex].bundledAt = new Date().toISOString();

        if (txHash) {
            this.pendingOps[opIndex].transactionHash = txHash;
        }

        // If bundled or failed, move to history after some time
        if (status === 'bundled' || status === 'failed' || status === 'confirmed' || status === 'removed') {
            setTimeout(() => {
                this.moveToHistory(hash);
            }, 5000);
        }

        return true;
    }

    private moveToHistory(hash: string): void {
        const opIndex = this.pendingOps.findIndex(op => op.hash === hash);
        if (opIndex !== -1) {
            const [op] = this.pendingOps.splice(opIndex, 1);
            this.historyOps.push(op);

            // Keep history size manageable
            if (this.historyOps.length > 1000) {
                this.historyOps = this.historyOps.slice(-500);
            }
        }
    }

    getHistory(count: number = 100): any[] {
        return this.historyOps.slice(-count).map(historyOp => {
            const userOp = this.inMemoryMempool.get(historyOp.hash);
            return {
                ...historyOp,
                userOp: userOp || null
            };
        });
    }

    clear(): void {
        this.inMemoryMempool.clear();
        this.senderNonces.clear();
        this.pendingOps = [];
        this.historyOps = [];
    }

    getMempoolSize(): { inMemory: number; pending: number; history: number } {
        return {
            inMemory: this.inMemoryMempool.size,
            pending: this.pendingOps.length,
            history: this.historyOps.length
        };
    }

    /**
     * Get gas price statistics for pending operations
     */
    getGasPriceStats(): {
        min: bigint;
        max: bigint;
        avg: bigint;
        count: number;
    } {
        const pending = this.pendingOps.filter(op => op.status === 'pending');

        if (pending.length === 0) {
            return { min: 0n, max: 0n, avg: 0n, count: 0 };
        }

        let total = 0n;
        let min = pending[0].maxFeePerGas || 0n;
        let max = pending[0].maxFeePerGas || 0n;

        for (const op of pending) {
            const price = op.maxFeePerGas || 0n;
            total += price;
            if (price < min) min = price;
            if (price > max) max = price;
        }

        const avg = total / BigInt(pending.length);

        return { min, max, avg, count: pending.length };
    }
}