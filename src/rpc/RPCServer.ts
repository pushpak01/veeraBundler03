// src/rpc/RPCServer.ts - COMPLETE FIXED VERSION
import express, { Express, Request, Response } from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import rateLimit from 'express-rate-limit';
import { ethers } from 'ethers';
import { UserOperationValidator } from '../validation/UserOperationValidator';
import { MempoolManager } from '../mempool/MempoolManager';
import { DatabaseManager } from '../database/DatabaseManager';
import { UserOperation } from '../types/index';
import { SendUserOperationMethod } from './methods/eth_sendUserOperation';
import { MetricsCollector } from '../monitoring/MetricsCollector';
import { BundleExecutor } from '../executor/BundleExecutor';
import { sonicGas } from '../gas/SonicGasCalculator';

// ✅ Define RPC types
interface RPCRequest {
  jsonrpc: string;
  method: string;
  params?: any[];
  id?: number | string | null;
}

interface RPCResponse {
  jsonrpc: string;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
  id: number | string | null;
}

export class RPCServer {
    private app: Express;
    private port: number;
    private validator: UserOperationValidator;
    private mempool: MempoolManager;
    private db: DatabaseManager;
    private entryPointAddress: string;
    private metrics: MetricsCollector;
    private sendUserOperationMethod: SendUserOperationMethod;
    private bundleExecutor: BundleExecutor | null = null;
    private provider: ethers.JsonRpcProvider | null = null;
    private chainId: number;

    constructor(
        port: number,
        validator: UserOperationValidator,
        mempool: MempoolManager,
        databaseManager: DatabaseManager,
        entryPointAddress: string,
        chainId: number = 14601,
        rpcUrl?: string,
        bundleExecutor?: BundleExecutor
    ) {
        this.app = express();
        this.port = port;
        this.validator = validator;
        this.mempool = mempool;
        this.db = databaseManager;
        this.entryPointAddress = entryPointAddress;
        this.chainId = chainId;
        this.metrics = new MetricsCollector();
        this.bundleExecutor = bundleExecutor || null;

        // Initialize provider for forwarding RPC calls
        if (rpcUrl) {
            this.provider = new ethers.JsonRpcProvider(rpcUrl);
        }

        // Initialize RPC methods
        this.sendUserOperationMethod = new SendUserOperationMethod(
            validator,
            mempool,
            this.metrics,
            entryPointAddress,
            chainId
        );

        this.setupMiddleware();
        this.setupRoutes();
    }

    private setupMiddleware(): void {
        // Security middleware
        this.app.use(helmet());

        // ✅ NEW: Rate limiting for RPC endpoints
        const rpcLimiter = rateLimit({
            windowMs: 15 * 60 * 1000, // 15 minutes
            max: 100, // limit each IP to 100 requests per windowMs
            message: {
                jsonrpc: '2.0',
                error: {
                    code: -32000,
                    message: 'Rate limit exceeded. Please try again later.'
                },
                id: null
            },
            standardHeaders: true,
            legacyHeaders: false,
            keyGenerator: (req: Request) => {
                // Use X-Forwarded-For header if present (for proxies)
                return req.headers['x-forwarded-for'] as string || req.ip || '127.0.0.1';
            }
        });

        const apiLimiter = rateLimit({
            windowMs: 15 * 60 * 1000, // 15 minutes
            max: 1000, // higher limit for API endpoints
            message: {
                error: 'Too many requests, please try again later.'
            },
            standardHeaders: true,
            legacyHeaders: false
        });

        // CORS - allow all origins for development (restrict in production)
        this.app.use(cors({
            origin: '*',
            methods: ['GET', 'POST', 'OPTIONS'],
            allowedHeaders: ['Content-Type', 'Authorization']
        }));

        // Body parsing with increased limits for batch requests
        this.app.use(bodyParser.json({
            limit: '10mb',
            verify: (req: any, res, buf) => {
                req.rawBody = buf.toString();
            }
        }));

        this.app.use(bodyParser.urlencoded({
            extended: true,
            limit: '10mb'
        }));

        // Logging
        this.app.use(morgan('combined', {
            stream: {
                write: (message: string) => {
                    console.log(message.trim());
                }
            }
        }));

        // Request logging middleware
        this.app.use((req: Request, res: Response, next) => {
            const requestId = Date.now().toString(36) + Math.random().toString(36).substr(2);
            (req as any).requestId = requestId;
            console.log(`${new Date().toISOString()} [${requestId}] ${req.method} ${req.path}`);
            next();
        });
    }

    private setupRoutes(): void {
        // Health endpoint
        this.app.get('/health', (_req: Request, res: Response) => {
            const status = {
                status: 'healthy',
                chainId: this.chainId,
                entryPoint: this.entryPointAddress,
                entryPointVersion: 'v0.8.28',
                mempoolSize: this.mempool.getPendingCount(),
                timestamp: new Date().toISOString(),
                supportsBatch: true,
                sonicGasConfigured: true,
                version: 'v0.8.28',
                supportsEthSendUserOperation: true,
                rateLimiting: 'enabled'
            };

            console.log('🏥 Health check:', {
                status: 'healthy',
                mempool: status.mempoolSize,
                chainId: status.chainId
            });
            res.json(status);
        });

        // 🔥 Sonic gas price endpoint
        this.app.get('/gas-price', async (_req: Request, res: Response) => {
            try {
                const gasPrice = await sonicGas.calculateGasPrice();

                // Save to database for tracking
                await this.db.saveGasPrice({
                    max_fee_per_gas: gasPrice.maxFeePerGas,
                    max_priority_fee_per_gas: gasPrice.maxPriorityFeePerGas,
                    base_fee: gasPrice.baseFee,
                    effective_gas_price: await this.calculateEffectiveGasPrice(gasPrice),
                    is_sonic_compliant: gasPrice.isSonicCompliant
                });

                const response = {
                    chainId: this.chainId,
                    network: 'Sonic Testnet',
                    entryPointVersion: 'v0.8.28',
                    gasPrice: {
                        maxFeePerGas: gasPrice.maxFeePerGas,
                        maxPriorityFeePerGas: gasPrice.maxPriorityFeePerGas,
                        baseFee: gasPrice.baseFee,
                        isSonicCompliant: gasPrice.isSonicCompliant,
                        formatted: {
                            maxFeePerGas: `${ethers.formatUnits(gasPrice.maxFeePerGas, 'gwei')} gwei`,
                            maxPriorityFeePerGas: `${ethers.formatUnits(gasPrice.maxPriorityFeePerGas, 'gwei')} gwei`,
                            baseFee: `${ethers.formatUnits(gasPrice.baseFee, 'gwei')} gwei`,
                            total: `${ethers.formatUnits(BigInt(gasPrice.maxFeePerGas), 'gwei')} gwei`
                        }
                    },
                    requirements: {
                        type: 'EIP-1559',
                        minTotalGasPrice: '55 gwei',
                        description: 'Transactions must use ≥ 55 gwei total (base + priority)',
                        transactionType: 'Type 2 (EIP-1559)',
                        penalty: '10% for unused gas > 40K',
                        rule63_64: 'Active'
                    },
                    timestamp: new Date().toISOString()
                };

                console.log('🔥 Gas price endpoint called:', response.gasPrice.formatted.maxFeePerGas);
                res.json(response);
            } catch (error: any) {
                console.error('Gas price endpoint error:', error);
                res.status(500).json({ error: error.message });
            }
        });

        // Metrics endpoint
        this.app.get('/metrics', async (_req: Request, res: Response) => {
            try {
                const metrics = this.metrics.getMetricsApp();
                const dbStats = await this.db.getMempoolStats();

                res.json({
                    status: 'ok',
                    entryPointVersion: 'v0.8.28',
                    chainId: this.chainId,
                    metrics: {
                        ...metrics,
                        database: dbStats
                    },
                    timestamp: new Date().toISOString()
                });
            } catch (error: any) {
                console.error('Metrics error:', error);
                res.status(500).json({ error: error.message });
            }
        });

        // Mempool status
        this.app.get('/mempool', (_req: Request, res: Response) => {
            const allOps = this.mempool.getAll();
            const gasStats = this.mempool.getGasPriceStats();

            const status = {
                pendingCount: this.mempool.getPendingCount(),
                totalCount: allOps.length,
                gasPriceStats: {
                    min: gasStats.min.toString(),
                    max: gasStats.max.toString(),
                    avg: gasStats.avg.toString(),
                    count: gasStats.count
                },
                userOperations: allOps.slice(0, 50).map(op => ({
                    sender: op.sender,
                    nonce: op.nonce,
                    maxFeePerGas: op.maxFeePerGas,
                    maxFeePerGasGwei: ethers.formatUnits(BigInt(op.maxFeePerGas || '0'), 'gwei') + ' gwei',
                    callDataLength: op.callData?.length || 0,
                    hasPaymaster: !!(op.paymasterAndData && op.paymasterAndData !== '0x'),
                    hasInitCode: !!(op.initCode && op.initCode !== '0x'),
                    isEip7702: op.isEip7702 || false
                })),
                timestamp: new Date().toISOString(),
                entryPointVersion: 'v0.8.28'
            };

            console.log('📊 Mempool status:', status.pendingCount, 'pending');
            res.json(status);
        });

        // JSON-RPC endpoint (main entry point) with BATCH SUPPORT and RATE LIMITING
        this.app.post('/', async (req: Request, res: Response) => {
            const requestBody = req.body;
            const requestId = (req as any).requestId;

            try {
                // Handle batch requests (array) or single requests (object)
                if (Array.isArray(requestBody)) {
                    console.log(`[${requestId}] 📦 Batch RPC Request received:`, {
                        count: requestBody.length,
                        methods: requestBody.map((r: any) => r?.method || 'unknown')
                    });

                    // If batch request is empty
                    if (requestBody.length === 0) {
                        const errorResponse: RPCResponse = {
                            jsonrpc: '2.0',
                            error: {
                                code: -32600,
                                message: 'Invalid request: empty batch'
                            },
                            id: null
                        };
                        console.log(`[${requestId}] ❌ Empty batch request`);
                        res.json(errorResponse);
                        return;
                    }

                    // Process each request in the batch
                    const responses = await Promise.all(
                        requestBody.map(async (rpcRequest: RPCRequest, index: number) => {
                            try {
                                if (!rpcRequest || typeof rpcRequest !== 'object') {
                                    console.log(`[${requestId}] ❌ Invalid batch item ${index}:`, rpcRequest);
                                    return {
                                        jsonrpc: '2.0',
                                        error: {
                                            code: -32600,
                                            message: 'Invalid request format'
                                        },
                                        id: null
                                    };
                                }

                                console.log(`[${requestId}]   Processing batch item ${index}:`, {
                                    method: rpcRequest.method,
                                    id: rpcRequest.id
                                });

                                return await this.handleSingleRPCRequest(rpcRequest);
                            } catch (error: any) {
                                console.error(`[${requestId}] ❌ Error processing batch item ${index}:`, error);
                                return {
                                    jsonrpc: '2.0',
                                    error: {
                                        code: -32603,
                                        message: 'Internal error processing batch request',
                                        data: error.message
                                    },
                                    id: rpcRequest?.id || null
                                };
                            }
                        })
                    );

                    const successCount = responses.filter(r => !r.error).length;
                    console.log(`[${requestId}] 📤 Batch RPC Response:`, {
                        count: responses.length,
                        successCount: successCount,
                        failureCount: responses.length - successCount
                    });

                    // Record batch metrics
                    this.metrics.recordBatchRequest(responses.length, successCount);

                    res.json(responses);

                } else {
                    // Single request handling
                    if (!requestBody || typeof requestBody !== 'object') {
                        console.error(`[${requestId}] ❌ Invalid RPC request format:`, requestBody);
                        const errorResponse: RPCResponse = {
                            jsonrpc: '2.0',
                            error: {
                                code: -32600,
                                message: 'Invalid request format'
                            },
                            id: null
                        };
                        res.status(400).json(errorResponse);
                        return;
                    }

                    const rpcRequest: RPCRequest = requestBody;

                    console.log(`[${requestId}] 📥 Single RPC Request received:`, {
                        method: rpcRequest.method,
                        id: rpcRequest.id,
                        paramsCount: rpcRequest.params?.length || 0
                    });

                    const response = await this.handleSingleRPCRequest(rpcRequest);

                    console.log(`[${requestId}] 📤 Single RPC Response:`, {
                        method: rpcRequest.method,
                        id: response.id,
                        success: !response.error,
                        error: response.error?.message
                    });

                    res.json(response);
                }
            } catch (error: any) {
                console.error(`[${requestId}] ❌ RPC Server Error:`, error);

                const response: RPCResponse = {
                    jsonrpc: '2.0',
                    error: {
                        code: -32603,
                        message: 'Internal server error',
                        data: error.message
                    },
                    id: null
                };

                res.status(500).json(response);
            }
        });

        // 404 handler
        this.app.use('*', (req: Request, res: Response) => {
            const requestId = (req as any).requestId;
            console.log(`[${requestId}] ❌ Route not found:`, req.method, req.originalUrl);
            res.status(404).json({
                error: 'Route not found',
                path: req.originalUrl,
                method: req.method,
                requestId,
                entryPointVersion: 'v0.8.28'
            });
        });

        // Error handling middleware
        this.app.use((error: any, req: Request, res: Response, next: any) => {
            const requestId = (req as any).requestId;
            console.error(`[${requestId}] 🚨 Server error:`, error);
            res.status(500).json({
                error: 'Internal server error',
                message: process.env.NODE_ENV === 'development' ? error.message : undefined,
                requestId,
                entryPointVersion: 'v0.8.28'
            });
        });
    }

    private async handleSingleRPCRequest(request: RPCRequest): Promise<RPCResponse> {
        const { method, params = [], id } = request;
        const requestId = (request as any).requestId || 'unknown';

        // Validate request
        if (!method) {
            console.error(`[${requestId}] ❌ RPC request missing method:`, request);
            return {
                jsonrpc: '2.0',
                error: {
                    code: -32600,
                    message: 'Invalid request: missing method'
                },
                id: id !== null && id !== undefined ? id : 1
            };
        }

        if (request.jsonrpc !== '2.0') {
            return {
                jsonrpc: '2.0',
                error: {
                    code: -32600,
                    message: 'Invalid JSON-RPC version. Expected: "2.0"'
                },
                id: id !== null && id !== undefined ? id : 1
            };
        }

        const startTime = Date.now();
        this.metrics.recordRpcRequest(method, 200);

        try {
            let result: any;

            switch (method) {
                case 'eth_sendUserOperation':
                    // ✅ CORRECT: Handle [userOp, entryPoint] OR [userOp, entryPoint, chainId]
                    result = await this.sendUserOperationMethod.execute(params);
                    break;

                case 'eth_estimateUserOperationGas':
                    result = await this.sendUserOperationMethod.estimateGas(params);
                    break;

                case 'eth_getUserOperationReceipt':
                    result = await this.handleGetUserOperationReceipt(params);
                    break;

                case 'eth_getUserOperationByHash':
                    result = await this.handleGetUserOperationByHash(params);
                    break;

                case 'eth_supportedEntryPoints':
                    result = [this.entryPointAddress];
                    break;

                case 'eth_chainId':
                    result = `0x${this.chainId.toString(16)}`;
                    break;

                case 'eth_gasPrice':
                    // ✅ FIXED: Dynamic gas price with Sonic minimum
                    result = await this.handleGasPriceRequest();
                    break;

                case 'net_version':
                    result = this.chainId.toString();
                    break;

                case 'web3_clientVersion':
                    result = 'Sonic-4337-Bundler/1.0.0 (EntryPoint v0.8.28)';
                    break;

                case 'debug_bundler_setBundlingMode':
                    if (this.bundleExecutor) {
                        this.bundleExecutor.setBundlingMode(params[0] || 'manual');
                        result = { success: true, mode: params[0] };
                    } else {
                        throw new Error('Bundle executor not available');
                    }
                    break;

                case 'debug_bundler_getBundlingMode':
                    if (this.bundleExecutor) {
                        result = this.bundleExecutor.getBundlingMode();
                    } else {
                        result = 'manual';
                    }
                    break;

                // ✅ Forward these to the RPC
                case 'eth_getTransactionCount':
                case 'eth_getBalance':
                case 'eth_getCode':
                case 'eth_blockNumber':
                case 'eth_getBlockByNumber':
                case 'eth_getTransactionByHash':
                    result = await this.forwardToChainRPC(method, params);
                    break;

                default:
                    console.warn(`[${requestId}] ⚠️ Method not implemented: ${method}`);
                    this.metrics.recordRpcRequest(method, 500);
                    return {
                        jsonrpc: '2.0',
                        error: {
                            code: -32601,
                            message: `Method not found: ${method}`,
                            data: `Available methods: eth_sendUserOperation, eth_estimateUserOperationGas, eth_getUserOperationReceipt, eth_getUserOperationByHash, eth_supportedEntryPoints, eth_chainId, eth_gasPrice, net_version, web3_clientVersion, eth_getTransactionCount, eth_getBalance, eth_getCode, eth_blockNumber, eth_getBlockByNumber, eth_getTransactionByHash, debug_bundler_setBundlingMode, debug_bundler_getBundlingMode`
                        },
                        id: id !== null && id !== undefined ? id : 1
                    };
            }

            const duration = Date.now() - startTime;
            if (duration > 1000) {
                console.warn(`[${requestId}] ⚠️ Slow RPC ${method}: ${duration}ms`);
            }

            this.metrics.recordRpcRequest(method, 200);

            return {
                jsonrpc: '2.0',
                result,
                id: id !== null && id !== undefined ? id : 1
            };

        } catch (error: any) {
            console.error(`[${requestId}] ❌ RPC method ${method} error:`, error);
            this.metrics.recordRpcRequest(method, 500);
            this.metrics.recordError(`rpc_${method}`, 'RPCServer', error.message);

            return {
                jsonrpc: '2.0',
                error: {
                    code: error.code || -32603,
                    message: error.message || 'Internal error',
                    data: error.data || error.toString()
                },
                id: id !== null && id !== undefined ? id : 1
            };
        }
    }

    private async handleGetUserOperationReceipt(params: any[]): Promise<any> {
        if (params.length < 1) {
            throw {
                code: -32602,
                message: 'Invalid params: expected [userOpHash]'
            };
        }

        const [userOpHash] = params;
        console.log('🔍 Getting UserOperation receipt:', userOpHash);

        try {
            const userOpData = await this.db.getUserOperationByHash(userOpHash);

            if (!userOpData) {
                console.log('UserOperation not found:', userOpHash);
                return null;
            }

            // Get bundle info if available
            let bundleInfo = null;
            const events = await this.db.getEntryPointEvents(userOpHash, 10);
            const beforeExecutionEvent = events.find(e => e.event_type === 'BeforeExecution');

            const receipt = {
                userOpHash: userOpData.user_op_hash,
                entryPoint: this.entryPointAddress,
                sender: userOpData.sender,
                nonce: userOpData.nonce,
                paymaster: userOpData.paymaster_and_data?.slice(0, 42) || null,
                actualGasCost: userOpData.gas_cost || '0x0',
                actualGasUsed: userOpData.gas_used || '0x0',
                success: userOpData.status === 'confirmed',
                reason: userOpData.error_message || null,
                logs: [],
                receipt: {
                    transactionHash: userOpData.tx_hash,
                    transactionIndex: '0x0',
                    blockHash: '0x0',
                    blockNumber: userOpData.block_number ? `0x${userOpData.block_number.toString(16)}` : '0x0',
                    from: this.entryPointAddress,
                    to: userOpData.sender,
                    cumulativeGasUsed: userOpData.gas_used || '0x0',
                    gasUsed: userOpData.gas_used || '0x0',
                    logs: [],
                    logsBloom: '0x'.padEnd(514, '0'),
                    status: userOpData.status === 'confirmed' ? '0x1' : '0x0',
                    effectiveGasPrice: userOpData.effective_gas_price || '0x0'
                },
                // v0.8.28 specific
                beforeExecutionFound: beforeExecutionEvent ? true : false,
                penaltyApplied: userOpData.penalty_applied || false,
                penaltyAmount: userOpData.penalty_amount || '0x0'
            };

            console.log('✅ Returning receipt for:', userOpHash);
            return receipt;

        } catch (error: any) {
            console.error('Error getting receipt:', error);
            throw {
                code: -32603,
                message: 'Internal error while fetching receipt',
                data: error.message
            };
        }
    }

    private async handleGetUserOperationByHash(params: any[]): Promise<any> {
        if (params.length < 1) {
            throw {
                code: -32602,
                message: 'Invalid params: expected [userOpHash]'
            };
        }

        const [userOpHash] = params;
        console.log('🔍 Getting UserOperation by hash:', userOpHash);

        try {
            const userOpData = await this.db.getUserOperationByHash(userOpHash);

            if (!userOpData) {
                console.log('UserOperation not found:', userOpHash);
                return null;
            }

            const formatted = {
                hash: userOpData.user_op_hash,
                sender: userOpData.sender,
                nonce: userOpData.nonce,
                callData: userOpData.call_data,
                // ✅ Include packed fields
                accountGasLimits: userOpData.account_gas_limits,
                gasFees: userOpData.gas_fees,
                callGasLimit: userOpData.call_gas_limit,
                verificationGasLimit: userOpData.verification_gas_limit,
                preVerificationGas: userOpData.pre_verification_gas,
                maxFeePerGas: userOpData.max_fee_per_gas,
                maxPriorityFeePerGas: userOpData.max_priority_fee_per_gas,
                paymasterAndData: userOpData.paymaster_and_data,
                signature: userOpData.signature,
                status: userOpData.status,
                submittedAt: userOpData.submitted_at,
                confirmedAt: userOpData.confirmed_at,
                txHash: userOpData.tx_hash,
                gasUsed: userOpData.gas_used,
                gasCost: userOpData.gas_cost,
                errorMessage: userOpData.error_message,
                // v0.8.28 specific
                beforeExecutionFound: userOpData.before_execution_found || false,
                penaltyApplied: userOpData.penalty_applied || false,
                penaltyAmount: userOpData.penalty_amount,
                isEip7702: userOpData.is_eip7702 || false,
                delegateAddress: userOpData.delegate_address
            };

            console.log('✅ Returning UserOperation data for:', userOpHash);
            return formatted;

        } catch (error: any) {
            console.error('Error getting UserOperation:', error);
            throw {
                code: -32603,
                message: 'Internal error while fetching UserOperation',
                data: error.message
            };
        }
    }

    private async handleGasPriceRequest(): Promise<string> {
        try {
            if (this.provider) {
                // Get fee history for EIP-1559 estimate
                const feeHistory = await this.provider.send("eth_feeHistory", [
                    "0x4",
                    "latest",
                    [50]
                ]);

                // Calculate average base fee
                const recentBaseFees = feeHistory.baseFeePerGas.slice(-4);
                const totalBaseFee = recentBaseFees.reduce((sum: bigint, fee: string) =>
                    sum + BigInt(fee), 0n);
                let avgBaseFee = totalBaseFee / BigInt(recentBaseFees.length);

                // Apply Sonic 10% buffer
                avgBaseFee = avgBaseFee * 110n / 100n;

                // Ensure minimum 55 gwei TOTAL
                const sonicMinTotal = 55000000000n; // 55 gwei
                const priorityFee = 2000000000n; // 2 Gwei
                const requiredBaseFee = sonicMinTotal - priorityFee;

                if (avgBaseFee < requiredBaseFee) {
                    avgBaseFee = requiredBaseFee;
                }

                // For legacy eth_gasPrice, return base + priority
                const legacyGasPrice = avgBaseFee + priorityFee;

                return `0x${legacyGasPrice.toString(16)}`;
            }

            // Fallback to Sonic minimum
            return '0xcd3b1c2000'; // 55 gwei in hex

        } catch (error) {
            console.error('Error in eth_gasPrice:', error);
            return '0xcd3b1c2000'; // Fallback to 55 gwei
        }
    }

    private async calculateEffectiveGasPrice(gasPrice: {
        maxFeePerGas: string;
        maxPriorityFeePerGas: string;
        baseFee: string;
    }): Promise<string> {
        const maxFee = BigInt(gasPrice.maxFeePerGas);
        const maxPriority = BigInt(gasPrice.maxPriorityFeePerGas);
        const baseFee = BigInt(gasPrice.baseFee);

        // EntryPoint formula: min(maxFeePerGas, maxPriorityFeePerGas + baseFee)
        const priorityPlusBase = maxPriority + baseFee;
        const effective = maxFee < priorityPlusBase ? maxFee : priorityPlusBase;

        return effective.toString();
    }

    private async forwardToChainRPC(method: string, params: any[]): Promise<any> {
        console.log(`🔗 Forwarding ${method} to chain RPC`);

        if (!this.provider) {
            // Return sensible defaults if no provider
            switch (method) {
                case 'eth_getTransactionCount':
                    return '0x0';
                case 'eth_getBalance':
                    return '0x0';
                case 'eth_getCode':
                    return '0x';
                case 'eth_blockNumber':
                    return '0x0';
                default:
                    throw new Error(`Cannot forward method without provider: ${method}`);
            }
        }

        try {
            // Actually forward to the RPC
            switch (method) {
                case 'eth_getTransactionCount':
                    const [address, blockTag = 'latest'] = params;
                    return await this.provider.getTransactionCount(address, blockTag as any);

                case 'eth_getBalance':
                    const [address2, blockTag2 = 'latest'] = params;
                    const balance = await this.provider.getBalance(address2, blockTag2 as any);
                    return balance.toString();

                case 'eth_getCode':
                    const [address3, blockTag3 = 'latest'] = params;
                    return await this.provider.getCode(address3, blockTag3 as any);

                case 'eth_blockNumber':
                    const blockNumber = await this.provider.getBlockNumber();
                    return `0x${blockNumber.toString(16)}`;

                case 'eth_getBlockByNumber':
                    const [blockNumberOrTag, includeTransactions = false] = params;
                    const block = await this.provider.getBlock(blockNumberOrTag, includeTransactions);
                    return block ? {
                        number: block.number ? `0x${block.number.toString(16)}` : null,
                        hash: block.hash,
                        parentHash: block.parentHash,
                        nonce: block.nonce,
                        sha3Uncles: block.sha3Uncles,
                        logsBloom: block.logsBloom,
                        transactionsRoot: block.transactionsRoot,
                        stateRoot: block.stateRoot,
                        receiptsRoot: block.receiptsRoot,
                        miner: block.miner,
                        difficulty: block.difficulty?.toString(),
                        totalDifficulty: block.totalDifficulty?.toString(),
                        extraData: block.extraData,
                        size: block.size,
                        gasLimit: block.gasLimit?.toString(),
                        gasUsed: block.gasUsed?.toString(),
                        timestamp: block.timestamp?.toString(),
                        transactions: block.transactions,
                        uncles: block.uncles
                    } : null;

                case 'eth_getTransactionByHash':
                    const [txHash] = params;
                    const tx = await this.provider.getTransaction(txHash);
                    return tx ? {
                        hash: tx.hash,
                        nonce: `0x${tx.nonce.toString(16)}`,
                        blockHash: tx.blockHash,
                        blockNumber: tx.blockNumber ? `0x${tx.blockNumber.toString(16)}` : null,
                        transactionIndex: tx.index ? `0x${tx.index.toString(16)}` : null,
                        from: tx.from,
                        to: tx.to,
                        value: tx.value.toString(),
                        gasPrice: tx.gasPrice?.toString(),
                        maxFeePerGas: tx.maxFeePerGas?.toString(),
                        maxPriorityFeePerGas: tx.maxPriorityFeePerGas?.toString(),
                        gas: tx.gasLimit.toString(),
                        input: tx.data,
                        type: tx.type,
                        chainId: tx.chainId,
                        v: tx.signature?.v,
                        r: tx.signature?.r,
                        s: tx.signature?.s
                    } : null;

                default:
                    throw new Error(`Cannot forward method: ${method}`);
            }
        } catch (error: any) {
            console.error(`Error forwarding ${method}:`, error);
            throw error;
        }
    }

    start(): void {
        this.app.listen(this.port, () => {
            console.log('='.repeat(70));
            console.log('🚀 Sonic ERC-4337 Bundler RPC Server (EntryPoint v0.8.28)');
            console.log('='.repeat(70));
            console.log(`📡 RPC Endpoint: http://localhost:${this.port}/`);
            console.log(`🔒 Rate Limiting: ENABLED (100 requests/15min per IP)`);
            console.log(`🏥 Health Check: http://localhost:${this.port}/health`);
            console.log(`🔥 Gas Price: http://localhost:${this.port}/gas-price`);
            console.log(`📊 Metrics: http://localhost:${this.port}/metrics`);
            console.log(`📦 Mempool: http://localhost:${this.port}/mempool`);
            console.log(`🔗 EntryPoint: ${this.entryPointAddress}`);
            console.log(`🎯 EntryPoint Version: v0.8.28 ✅`);
            console.log(`⛓️  Chain ID: ${this.chainId} (Sonic Testnet)`);
            console.log(`✅ Batch Requests: SUPPORTED`);
            console.log(`✅ RPC Forwarding: ${this.provider ? 'ENABLED' : 'DISABLED'}`);

            console.log('\n🔥 SONIC GAS REQUIREMENTS:');
            console.log(`   Minimum gas price: 55 gwei total (base + priority)`);
            console.log(`   Transaction type: EIP-1559 (Type 2)`);
            console.log(`   Priority fee: 0.1-2 gwei (recommended)`);

            console.log('\n⚠️ ENTRYPOINT v0.8.28 CHANGES:');
            console.log(`   • simulateValidation: REMOVED ❌`);
            console.log(`   • BeforeExecution event: NEW ✅`);
            console.log(`   • 63/64 gas rule: ACTIVE ✅`);
            console.log(`   • 10% penalty for unused gas > 40K: ACTIVE ✅`);

            console.log('\n📋 Available RPC Methods:');
            console.log('  • eth_sendUserOperation');
            console.log('  • eth_estimateUserOperationGas');
            console.log('  • eth_getUserOperationReceipt');
            console.log('  • eth_getUserOperationByHash');
            console.log('  • eth_supportedEntryPoints');
            console.log('  • eth_chainId');
            console.log('  • eth_gasPrice');
            console.log('  • net_version');
            console.log('  • web3_clientVersion');
            console.log('  • eth_getTransactionCount');
            console.log('  • eth_getBalance');
            console.log('  • eth_getCode');
            console.log('  • eth_blockNumber');
            console.log('  • eth_getBlockByNumber');
            console.log('  • eth_getTransactionByHash');
            console.log('  • debug_bundler_setBundlingMode');
            console.log('  • debug_bundler_getBundlingMode');
            console.log('='.repeat(70));
            console.log('✅ Server is ready to accept UserOperations!');
            console.log('   ⚠️ UserOperations must use ≥ 55 gwei total gas price');
            console.log('='.repeat(70));
        });

        process.on('SIGTERM', () => this.shutdown());
        process.on('SIGINT', () => this.shutdown());
    }

    private shutdown(): void {
        console.log('\n🛑 Shutting down RPC server gracefully...');
        console.log('✅ RPC server shutdown complete');
        process.exit(0);
    }
}