// src/database/DatabaseManager.ts
import sqlite3 from 'sqlite3';
import { UserOperation } from '../types/index';
import fs from 'fs';
import path from 'path';

export class DatabaseManager {
    private db: sqlite3.Database;
    private dbPath: string;

    constructor(databasePath: string = './bundler.db') {
        this.dbPath = databasePath;
        this.db = new sqlite3.Database(databasePath);
        console.log(`📂 Database initialized at: ${path.resolve(databasePath)}`);
        this.initializeDatabase();
    }

    private initializeDatabase(): void {
        console.log('🔄 Initializing database schema for EntryPoint v0.8.28...');

        // Create all tables with CORRECT EntryPoint v0.8.28 schema
        this.createCoreTables();
        this.createBundleTables();
        this.createEventTables();

        // Check and fix any schema issues
        setTimeout(() => this.verifyAndFixSchema(), 500);
    }

    private createCoreTables(): void {
        const coreSchema = `
            -- Main user operations table - CORRECTED for EntryPoint v0.8.28 packed format
            CREATE TABLE IF NOT EXISTS user_operations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,

                -- Core fields
                user_op_hash TEXT UNIQUE NOT NULL,
                sender TEXT NOT NULL,
                nonce TEXT NOT NULL,
                init_code TEXT,
                call_data TEXT,

                -- ✅ FIXED: Store PACKED gas fields as EntryPoint expects
                account_gas_limits TEXT,        -- bytes32: (verificationGasLimit << 128) | callGasLimit
                gas_fees TEXT,                  -- bytes32: (maxPriorityFeePerGas << 128) | maxFeePerGas

                pre_verification_gas TEXT NOT NULL,
                paymaster_and_data TEXT,
                signature TEXT NOT NULL,

                -- Status tracking fields
                status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'submitted', 'confirmed', 'failed', 'rejected')),
                submitted_at DATETIME,
                confirmed_at DATETIME,
                tx_hash TEXT,
                gas_used TEXT,
                gas_cost TEXT,
                block_number INTEGER,
                error_message TEXT,

                -- Optional fields
                paymaster TEXT,
                paymaster_verification_gas_limit TEXT,
                paymaster_post_op_gas_limit TEXT,
                is_eip7702 BOOLEAN DEFAULT FALSE,
                delegate_address TEXT,           -- For EIP-7702
                validation_data TEXT,
                required_prefund TEXT,
                effective_gas_price TEXT,

                -- v0.8.28 specific
                before_execution_found BOOLEAN DEFAULT FALSE,
                penalty_applied BOOLEAN DEFAULT FALSE,
                penalty_amount TEXT,

                -- Metadata
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                entry_point TEXT DEFAULT '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
                chain_id INTEGER DEFAULT 14601
            );

            -- Indexes
            CREATE INDEX IF NOT EXISTS idx_user_ops_status ON user_operations(status);
            CREATE INDEX IF NOT EXISTS idx_user_ops_sender ON user_operations(sender);
            CREATE INDEX IF NOT EXISTS idx_user_ops_nonce ON user_operations(sender, nonce);
            CREATE INDEX IF NOT EXISTS idx_user_ops_created ON user_operations(created_at);
            CREATE INDEX IF NOT EXISTS idx_user_ops_hash ON user_operations(user_op_hash);
            CREATE INDEX IF NOT EXISTS idx_user_ops_packed_gas ON user_operations(account_gas_limits);
            CREATE INDEX IF NOT EXISTS idx_user_ops_packed_fees ON user_operations(gas_fees);
            CREATE INDEX IF NOT EXISTS idx_user_ops_before_exec ON user_operations(before_execution_found);
            CREATE INDEX IF NOT EXISTS idx_user_ops_penalty ON user_operations(penalty_applied);
        `;

        this.db.exec(coreSchema, (err: any) => {
            if (err) {
                console.error('❌ Error creating core tables:', err.message);
                this.tryEmergencyFix();
            } else {
                console.log('✅ Core tables created with packed gas fields');
            }
        });
    }

    private createBundleTables(): void {
        const bundleSchema = `
            -- Bundles table with v0.8.28 fields
            CREATE TABLE IF NOT EXISTS bundles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                bundle_hash TEXT UNIQUE NOT NULL,
                tx_hash TEXT,
                user_op_count INTEGER NOT NULL,
                total_gas_estimated TEXT,
                total_gas_used TEXT,
                total_gas_cost TEXT,
                expected_profit TEXT,
                actual_profit TEXT,
                status TEXT DEFAULT 'submitted' CHECK(status IN ('submitted', 'confirmed', 'failed')),
                block_number INTEGER,

                -- v0.8.28 specific
                before_execution_found BOOLEAN DEFAULT FALSE,
                inner_out_of_gas BOOLEAN DEFAULT FALSE,
                low_prefund_revert BOOLEAN DEFAULT FALSE,

                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                submitted_at DATETIME,
                confirmed_at DATETIME
            );

            -- Bundle composition table
            CREATE TABLE IF NOT EXISTS bundle_composition (
                bundle_id INTEGER NOT NULL,
                user_op_hash TEXT NOT NULL,
                position_index INTEGER NOT NULL,
                penalty_applied BOOLEAN DEFAULT FALSE,
                penalty_amount TEXT,
                before_execution_found BOOLEAN DEFAULT FALSE,
                PRIMARY KEY (bundle_id, user_op_hash),
                FOREIGN KEY (bundle_id) REFERENCES bundles(id),
                FOREIGN KEY (user_op_hash) REFERENCES user_operations(user_op_hash)
            );

            -- Indexes for bundles
            CREATE INDEX IF NOT EXISTS idx_bundles_status ON bundles(status);
            CREATE INDEX IF NOT EXISTS idx_bundles_created ON bundles(created_at);
            CREATE INDEX IF NOT EXISTS idx_bundles_hash ON bundles(bundle_hash);
            CREATE INDEX IF NOT EXISTS idx_bundles_before_exec ON bundles(before_execution_found);
            CREATE INDEX IF NOT EXISTS idx_bundle_comp_bundle ON bundle_composition(bundle_id);
            CREATE INDEX IF NOT EXISTS idx_bundle_comp_userop ON bundle_composition(user_op_hash);
            CREATE INDEX IF NOT EXISTS idx_bundle_comp_penalty ON bundle_composition(penalty_applied);
        `;

        this.db.exec(bundleSchema, (err: any) => {
            if (err) {
                console.error('❌ Error creating bundle tables:', err.message);
            } else {
                console.log('✅ Bundle tables created with v0.8.28 fields');
            }
        });
    }

    private createEventTables(): void {
        const eventSchema = `
            -- EntryPoint v0.8.28 events table
            CREATE TABLE IF NOT EXISTS entrypoint_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type TEXT NOT NULL CHECK(event_type IN (
                    'UserOperationEvent',
                    'UserOperationRevertReason',
                    'PostOpReverted',
                    'UserOperationPrefundTooLow',
                    'AccountDeployed',
                    'BeforeExecution',
                    'SignatureAggregatorChanged'
                )),
                user_op_hash TEXT,
                sender TEXT,
                paymaster TEXT,
                success BOOLEAN,
                gas_used TEXT,
                gas_cost TEXT,
                revert_reason TEXT,
                block_number INTEGER,
                tx_hash TEXT,

                -- v0.8.28 specific fields
                aggregator TEXT,
                inner_revert_code TEXT,  -- INNER_OUT_OF_GAS or INNER_REVERT_LOW_PREFUND

                logged_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_op_hash) REFERENCES user_operations(user_op_hash)
            );

            -- Deposit tracking table
            CREATE TABLE IF NOT EXISTS deposits (
                address TEXT PRIMARY KEY,
                deposit_wei TEXT NOT NULL,
                is_staked BOOLEAN DEFAULT FALSE,
                stake_amount TEXT,
                unstake_delay_sec INTEGER,
                withdraw_time INTEGER,
                last_checked DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            -- Gas price tracking
            CREATE TABLE IF NOT EXISTS gas_prices (
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP PRIMARY KEY,
                max_fee_per_gas TEXT NOT NULL,
                max_priority_fee_per_gas TEXT NOT NULL,
                base_fee TEXT NOT NULL,
                effective_gas_price TEXT NOT NULL,
                is_sonic_compliant BOOLEAN NOT NULL,
                chain_id INTEGER DEFAULT 14601
            );

            -- Indexes for events
            CREATE INDEX IF NOT EXISTS idx_events_userop ON entrypoint_events(user_op_hash);
            CREATE INDEX IF NOT EXISTS idx_events_type ON entrypoint_events(event_type);
            CREATE INDEX IF NOT EXISTS idx_events_block ON entrypoint_events(block_number);
            CREATE INDEX IF NOT EXISTS idx_events_before_exec ON entrypoint_events(event_type) WHERE event_type = 'BeforeExecution';
            CREATE INDEX IF NOT EXISTS idx_deposits_address ON deposits(address);
            CREATE INDEX IF NOT EXISTS idx_deposits_balance ON deposits(deposit_wei DESC);
            CREATE INDEX IF NOT EXISTS idx_gas_prices_time ON gas_prices(timestamp DESC);
        `;

        this.db.exec(eventSchema, (err: any) => {
            if (err) {
                console.error('❌ Error creating event tables:', err.message);
            } else {
                console.log('✅ Event tables created with v0.8.28 events');
            }
        });
    }

    private verifyAndFixSchema(): void {
        console.log('🔍 Verifying database schema for v0.8.28 compatibility...');

        // Check for missing packed fields and add them
        this.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='user_operations'",
        (err: any, row: any) => {
            if (err || !row) return;

            // Check if packed columns exist
            this.db.all("PRAGMA table_info(user_operations)", (err: any, columns: any[]) => {
                if (err) return;

                const columnNames = columns.map(c => c.name);
                const missingColumns = [];

                if (!columnNames.includes('account_gas_limits')) missingColumns.push('account_gas_limits');
                if (!columnNames.includes('gas_fees')) missingColumns.push('gas_fees');
                if (!columnNames.includes('before_execution_found')) missingColumns.push('before_execution_found');
                if (!columnNames.includes('penalty_applied')) missingColumns.push('penalty_applied');

                if (missingColumns.length > 0) {
                    console.log(`⚠️ Adding missing v0.8.28 columns: ${missingColumns.join(', ')}`);
                    this.addMissingColumns(missingColumns);
                }
            });
        });
    }

    private addMissingColumns(columns: string[]): void {
        columns.forEach(column => {
            let columnDefinition = '';
            switch(column) {
                case 'account_gas_limits':
                    columnDefinition = 'account_gas_limits TEXT';
                    break;
                case 'gas_fees':
                    columnDefinition = 'gas_fees TEXT';
                    break;
                case 'before_execution_found':
                    columnDefinition = 'before_execution_found BOOLEAN DEFAULT FALSE';
                    break;
                case 'penalty_applied':
                    columnDefinition = 'penalty_applied BOOLEAN DEFAULT FALSE';
                    break;
                default:
                    return;
            }

            this.db.run(`ALTER TABLE user_operations ADD COLUMN ${columnDefinition}`, (err: any) => {
                if (err) {
                    console.error(`❌ Failed to add column ${column}:`, err.message);
                } else {
                    console.log(`✅ Added column ${column}`);
                }
            });
        });
    }

    private tryEmergencyFix(): void {
        console.log('🚨 Attempting emergency database fix...');

        const emergencySchema = `
            CREATE TABLE IF NOT EXISTS user_operations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_op_hash TEXT UNIQUE NOT NULL,
                sender TEXT NOT NULL,
                nonce TEXT NOT NULL,
                init_code TEXT,
                call_data TEXT,
                account_gas_limits TEXT,
                gas_fees TEXT,
                pre_verification_gas TEXT NOT NULL,
                paymaster_and_data TEXT,
                signature TEXT NOT NULL,
                status TEXT DEFAULT 'pending',
                before_execution_found BOOLEAN DEFAULT FALSE,
                penalty_applied BOOLEAN DEFAULT FALSE,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `;

        this.db.exec(emergencySchema, (err: any) => {
            if (err) {
                console.error('❌ Emergency fix failed:', err.message);
            } else {
                console.log('✅ Emergency table created with v0.8.28 fields');
            }
        });
    }

    async saveUserOperation(userOp: UserOperation, userOpHash: string): Promise<void> {
        console.log(`💾 Saving UserOperation with packed fields: ${userOpHash.substring(0, 16)}...`);
        console.log(`   Sender: ${userOp.sender}`);
        console.log(`   Status: ${userOp.status || 'pending'}`);

        return new Promise((resolve, reject) => {
            const sql = `
                INSERT INTO user_operations (
                    user_op_hash, sender, nonce, init_code, call_data,
                    account_gas_limits, gas_fees, pre_verification_gas,
                    paymaster_and_data, signature, status,
                    paymaster, paymaster_verification_gas_limit, paymaster_post_op_gas_limit,
                    is_eip7702, delegate_address
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;

            const initCodeValue = userOp.initCode && userOp.initCode !== '0x' ? userOp.initCode : null;
            const paymasterAndDataValue = userOp.paymasterAndData && userOp.paymasterAndData !== '0x'
                ? userOp.paymasterAndData
                : null;

            // Extract paymaster address if present
            let paymasterAddress = null;
            if (paymasterAndDataValue && paymasterAndDataValue !== '0x') {
                try {
                    paymasterAddress = '0x' + paymasterAndDataValue.slice(2, 42);
                } catch {
                    paymasterAddress = null;
                }
            }

            // ✅ FIXED: Use packed fields
            const params = [
                userOpHash,
                userOp.sender,
                userOp.nonce,
                initCodeValue,
                userOp.callData || '0x',
                userOp.accountGasLimits || null,    // Packed account gas limits
                userOp.gasFees || null,             // Packed gas fees
                userOp.preVerificationGas,
                paymasterAndDataValue,
                userOp.signature,
                userOp.status || 'pending',
                paymasterAddress,
                userOp.paymasterVerificationGasLimit || null,
                userOp.paymasterPostOpGasLimit || null,
                userOp.isEip7702 || false,
                userOp.delegateAddress || null
            ];

            const stmt = this.db.prepare(sql);

            stmt.run(params, function(this: any, err: Error | null) {
                if (err) {
                    console.error('❌ Database save error:', err.message);
                    console.error('SQL Error details:', err);
                    reject(err);
                } else {
                    console.log(`✅ UserOperation saved with packed fields: ${userOpHash}`);
                    console.log(`   Last insert ID: ${this.lastID}`);
                    resolve();
                }
            });

            stmt.finalize();
        });
    }

    async updateUserOperationValidationData(
        userOpHash: string,
        validationData?: string,
        requiredPrefund?: string,
        effectiveGasPrice?: string
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            const sql = `
                UPDATE user_operations
                SET validation_data = ?, required_prefund = ?, effective_gas_price = ?, updated_at = CURRENT_TIMESTAMP
                WHERE user_op_hash = ?
            `;

            this.db.run(sql, [validationData || null, requiredPrefund || null, effectiveGasPrice || null, userOpHash],
                (err: any) => {
                if (err) {
                    console.error('❌ Error updating validation data:', err.message);
                    reject(err);
                } else {
                    console.log(`✅ Updated validation data for: ${userOpHash}`);
                    resolve();
                }
            });
        });
    }

    async saveBundle(
        bundleHash: string,
        txHash: string,
        userOpHashes: string[]
    ): Promise<number> {
        return new Promise((resolve, reject) => {
            this.db.run(
                `INSERT INTO bundles (bundle_hash, tx_hash, user_op_count, status, submitted_at)
                 VALUES (?, ?, ?, 'submitted', CURRENT_TIMESTAMP)`,
                [bundleHash, txHash, userOpHashes.length],
                function(this: any, err: any) {
                    if (err) {
                        reject(err);
                    } else {
                        const bundleId = this.lastID;

                        // Save bundle composition with penalty tracking
                        const stmt = this.db.prepare(
                            `INSERT INTO bundle_composition (bundle_id, user_op_hash, position_index)
                             VALUES (?, ?, ?)`
                        );

                        userOpHashes.forEach((hash, index) => {
                            stmt.run([bundleId, hash, index]);
                        });

                        stmt.finalize();
                        resolve(bundleId);
                    }
                }
            );
        });
    }

    async updateBundleStatus(
        bundleHash: string,
        status: string,
        blockNumber?: number,
        totalGasUsed?: string,
        totalGasCost?: string,
        beforeExecutionFound?: boolean,
        actualProfit?: string
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            let query = `UPDATE bundles SET status = ?, updated_at = CURRENT_TIMESTAMP`;
            const params: any[] = [status];

            if (blockNumber !== undefined) {
                query += ', block_number = ?';
                params.push(blockNumber);
            }
            if (totalGasUsed) {
                query += ', total_gas_used = ?';
                params.push(totalGasUsed);
            }
            if (totalGasCost) {
                query += ', total_gas_cost = ?';
                params.push(totalGasCost);
            }
            if (beforeExecutionFound !== undefined) {
                query += ', before_execution_found = ?';
                params.push(beforeExecutionFound);
            }
            if (actualProfit) {
                query += ', actual_profit = ?';
                params.push(actualProfit);
            }
            if (status === 'confirmed') {
                query += ', confirmed_at = CURRENT_TIMESTAMP';
            }

            query += ' WHERE bundle_hash = ?';
            params.push(bundleHash);

            this.db.run(query, params, (err: any) => {
                if (err) reject(err);
                else {
                    console.log(`✅ Bundle ${bundleHash} updated to ${status}`);
                    resolve();
                }
            });
        });
    }

    async updateBundleCompositionPenalty(
        bundleId: number,
        userOpHash: string,
        penaltyApplied: boolean,
        penaltyAmount?: string,
        beforeExecutionFound?: boolean
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            let query = `UPDATE bundle_composition SET penalty_applied = ?`;
            const params: any[] = [penaltyApplied];

            if (penaltyAmount) {
                query += ', penalty_amount = ?';
                params.push(penaltyAmount);
            }
            if (beforeExecutionFound !== undefined) {
                query += ', before_execution_found = ?';
                params.push(beforeExecutionFound);
            }

            query += ' WHERE bundle_id = ? AND user_op_hash = ?';
            params.push(bundleId, userOpHash);

            this.db.run(query, params, (err: any) => {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    async updateUserOperationStatus(
        userOpHash: string,
        status: string,
        txHash?: string,
        gasUsed?: string,
        gasCost?: string,
        errorMessage?: string,
        blockNumber?: number,
        penaltyApplied?: boolean,
        penaltyAmount?: string,
        beforeExecutionFound?: boolean
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            let query = `UPDATE user_operations SET status = ?, updated_at = CURRENT_TIMESTAMP`;
            const params: any[] = [status];

            if (txHash) {
                query += ', tx_hash = ?';
                params.push(txHash);
            }
            if (gasUsed) {
                query += ', gas_used = ?';
                params.push(gasUsed);
            }
            if (gasCost) {
                query += ', gas_cost = ?';
                params.push(gasCost);
            }
            if (errorMessage) {
                query += ', error_message = ?';
                params.push(errorMessage);
            }
            if (blockNumber !== undefined) {
                query += ', block_number = ?';
                params.push(blockNumber);
            }
            if (penaltyApplied !== undefined) {
                query += ', penalty_applied = ?';
                params.push(penaltyApplied);
            }
            if (penaltyAmount) {
                query += ', penalty_amount = ?';
                params.push(penaltyAmount);
            }
            if (beforeExecutionFound !== undefined) {
                query += ', before_execution_found = ?';
                params.push(beforeExecutionFound);
            }
            if (status === 'submitted') {
                query += ', submitted_at = CURRENT_TIMESTAMP';
            } else if (status === 'confirmed') {
                query += ', confirmed_at = CURRENT_TIMESTAMP';
            }

            query += ' WHERE user_op_hash = ?';
            params.push(userOpHash);

            this.db.run(query, params, (err: any) => {
                if (err) {
                    console.error('❌ Error updating UserOperation status:', err.message);
                    reject(err);
                } else {
                    console.log(`✅ Updated UserOperation ${userOpHash} status to ${status}`);
                    resolve();
                }
            });
        });
    }

    async saveEntryPointEvent(event: {
        event_type: string;
        user_op_hash?: string;
        sender?: string;
        paymaster?: string;
        success?: boolean;
        gas_used?: string;
        gas_cost?: string;
        revert_reason?: string;
        block_number?: number;
        tx_hash?: string;
        aggregator?: string;
        inner_revert_code?: string;
    }): Promise<void> {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT INTO entrypoint_events (
                    event_type, user_op_hash, sender, paymaster, success,
                    gas_used, gas_cost, revert_reason, block_number, tx_hash,
                    aggregator, inner_revert_code
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;

            const params = [
                event.event_type,
                event.user_op_hash || null,
                event.sender || null,
                event.paymaster || null,
                event.success || null,
                event.gas_used || null,
                event.gas_cost || null,
                event.revert_reason || null,
                event.block_number || null,
                event.tx_hash || null,
                event.aggregator || null,
                event.inner_revert_code || null
            ];

            this.db.run(sql, params, (err: any) => {
                if (err) reject(err);
                else {
                    console.log(`✅ Saved EntryPoint event: ${event.event_type}`);
                    resolve();
                }
            });
        });
    }

    async saveGasPrice(gasPrice: {
        max_fee_per_gas: string;
        max_priority_fee_per_gas: string;
        base_fee: string;
        effective_gas_price: string;
        is_sonic_compliant: boolean;
    }): Promise<void> {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT INTO gas_prices (
                    max_fee_per_gas, max_priority_fee_per_gas, base_fee,
                    effective_gas_price, is_sonic_compliant
                ) VALUES (?, ?, ?, ?, ?)
            `;

            this.db.run(sql, [
                gasPrice.max_fee_per_gas,
                gasPrice.max_priority_fee_per_gas,
                gasPrice.base_fee,
                gasPrice.effective_gas_price,
                gasPrice.is_sonic_compliant
            ], (err: any) => {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    async updateDeposit(
        address: string,
        depositWei: string,
        isStaked: boolean = false,
        stakeAmount?: string,
        unstakeDelaySec?: number,
        withdrawTime?: number
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT OR REPLACE INTO deposits (
                    address, deposit_wei, is_staked, stake_amount,
                    unstake_delay_sec, withdraw_time, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `;

            this.db.run(sql, [
                address,
                depositWei,
                isStaked,
                stakeAmount || null,
                unstakeDelaySec || null,
                withdrawTime || null
            ], (err: any) => {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    async getDeposit(address: string): Promise<{
        deposit_wei: string;
        is_staked: boolean;
        stake_amount?: string;
        unstake_delay_sec?: number;
        withdraw_time?: number;
        last_checked: string;
    } | null> {
        return new Promise((resolve, reject) => {
            this.db.get(
                `SELECT deposit_wei, is_staked, stake_amount, unstake_delay_sec,
                        withdraw_time, last_checked
                 FROM deposits WHERE address = ?`,
                [address],
                (err: any, row: any) => {
                    if (err) reject(err);
                    else resolve(row || null);
                }
            );
        });
    }

    async getUserOperationByHash(userOpHash: string): Promise<any> {
        return new Promise((resolve, reject) => {
            this.db.get(
                `SELECT * FROM user_operations WHERE user_op_hash = ?`,
                [userOpHash],
                (err: any, row: any) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });
    }

    async getPendingUserOperations(limit: number = 100): Promise<any[]> {
        return new Promise((resolve, reject) => {
            this.db.all(
                `SELECT * FROM user_operations
                 WHERE status = 'pending'
                 ORDER BY CAST(pre_verification_gas AS INTEGER) DESC
                 LIMIT ?`,
                [limit],
                (err: any, rows: any) => {
                    if (err) reject(err);
                    else resolve(rows);
                }
            );
        });
    }

    async getBundleByHash(bundleHash: string): Promise<any> {
        return new Promise((resolve, reject) => {
            this.db.get(
                `SELECT * FROM bundles WHERE bundle_hash = ?`,
                [bundleHash],
                (err: any, row: any) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });
    }

    async getBundleComposition(bundleId: number): Promise<any[]> {
        return new Promise((resolve, reject) => {
            this.db.all(
                `SELECT bc.*, uo.sender, uo.status, uo.before_execution_found, uo.penalty_applied
                 FROM bundle_composition bc
                 JOIN user_operations uo ON bc.user_op_hash = uo.user_op_hash
                 WHERE bc.bundle_id = ?
                 ORDER BY bc.position_index`,
                [bundleId],
                (err: any, rows: any) => {
                    if (err) reject(err);
                    else resolve(rows);
                }
            );
        });
    }

    async getEntryPointEvents(userOpHash?: string, limit: number = 100): Promise<any[]> {
        return new Promise((resolve, reject) => {
            let query = `SELECT * FROM entrypoint_events`;
            const params: any[] = [];

            if (userOpHash) {
                query += ` WHERE user_op_hash = ?`;
                params.push(userOpHash);
            }

            query += ` ORDER BY logged_at DESC LIMIT ?`;
            params.push(limit);

            this.db.all(query, params, (err: any, rows: any) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
    }

    async getMempoolStats(): Promise<{
        total: number;
        pending: number;
        confirmed: number;
        failed: number;
        withBeforeExecution: number;
        withPenalty: number;
        avgGasPrice: string;
        totalDeposits: string;
    }> {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT
                    COUNT(*) as total,
                    SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
                    SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) as confirmed,
                    SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
                    SUM(CASE WHEN before_execution_found = TRUE THEN 1 ELSE 0 END) as with_before_execution,
                    SUM(CASE WHEN penalty_applied = TRUE THEN 1 ELSE 0 END) as with_penalty
                FROM user_operations
            `, async (err: any, row: any) => {
                if (err) {
                    reject(err);
                    return;
                }

                // Get deposit stats
                this.db.get(`
                    SELECT SUM(CAST(deposit_wei AS INTEGER)) as total_deposits
                    FROM deposits
                `, (depositErr: any, depositRow: any) => {
                    if (depositErr) {
                        console.error('Error getting deposit stats:', depositErr);
                        resolve({
                            total: row?.total || 0,
                            pending: row?.pending || 0,
                            confirmed: row?.confirmed || 0,
                            failed: row?.failed || 0,
                            withBeforeExecution: row?.with_before_execution || 0,
                            withPenalty: row?.with_penalty || 0,
                            avgGasPrice: '0',
                            totalDeposits: '0'
                        });
                    } else {
                        resolve({
                            total: row?.total || 0,
                            pending: row?.pending || 0,
                            confirmed: row?.confirmed || 0,
                            failed: row?.failed || 0,
                            withBeforeExecution: row?.with_before_execution || 0,
                            withPenalty: row?.with_penalty || 0,
                            avgGasPrice: '0',
                            totalDeposits: depositRow?.total_deposits || '0'
                        });
                    }
                });
            });
        });
    }

    async getRecentBundles(limit: number = 10): Promise<any[]> {
        return new Promise((resolve, reject) => {
            this.db.all(`
                SELECT
                    b.*,
                    COUNT(bc.user_op_hash) as actual_user_op_count,
                    SUM(CASE WHEN bc.before_execution_found = TRUE THEN 1 ELSE 0 END) as before_execution_count,
                    SUM(CASE WHEN bc.penalty_applied = TRUE THEN 1 ELSE 0 END) as penalty_count
                FROM bundles b
                LEFT JOIN bundle_composition bc ON b.id = bc.bundle_id
                GROUP BY b.id
                ORDER BY b.created_at DESC
                LIMIT ?
            `, [limit], (err: any, rows: any) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
    }

    async clearPendingUserOps(): Promise<void> {
        return new Promise((resolve, reject) => {
            this.db.run(
                "UPDATE user_operations SET status = 'failed', error_message = 'Cleared on restart' WHERE status = 'pending'",
                (err: any) => {
                    if (err) reject(err);
                    else {
                        console.log('✅ Cleared pending UserOperations');
                        resolve();
                    }
                }
            );
        });
    }

    async healthCheck(): Promise<boolean> {
        return new Promise((resolve) => {
            this.db.get('SELECT 1 as health', (err: any) => {
                if (err) {
                    console.error('Database health check failed:', err);
                    resolve(false);
                } else {
                    resolve(true);
                }
            });
        });
    }

    async close(): Promise<void> {
        return new Promise((resolve) => {
            this.db.close((err: any) => {
                if (err) {
                    console.error('Error closing database:', err);
                } else {
                    console.log('✅ Database connection closed');
                }
                resolve();
            });
        });
    }

    async backupDatabase(): Promise<void> {
        return new Promise((resolve, reject) => {
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const backupPath = `${this.dbPath}.backup-${timestamp}`;

            this.db.serialize(() => {
                this.db.run(`VACUUM INTO '${backupPath}'`, (err: any) => {
                    if (err) {
                        console.error('❌ Database backup failed:', err.message);
                        reject(err);
                    } else {
                        console.log(`✅ Database backed up to: ${backupPath}`);
                        resolve();
                    }
                });
            });
        });
    }

    async getDatabaseSize(): Promise<number> {
        return new Promise((resolve) => {
            if (fs.existsSync(this.dbPath)) {
                const stats = fs.statSync(this.dbPath);
                resolve(stats.size);
            } else {
                resolve(0);
            }
        });
    }
}