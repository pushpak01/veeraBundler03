// src/index.ts - COMPLETE FIXED VERSION
import { ethers } from 'ethers';
import 'dotenv/config';
import { BlockchainService } from './blockchain/BlockchainService';
import { DatabaseManager } from './database/DatabaseManager';
import { UserOperationValidator } from './validation/UserOperationValidator';
import { MempoolManager } from './mempool/MempoolManager';
import { BundleExecutor } from './executor/BundleExecutor';
import { RPCServer } from './rpc/RPCServer';
import { MetricsCollector } from './monitoring/MetricsCollector';
import { sonicGas } from './gas/SonicGasCalculator';

// Configuration from environment variables
const RPC_URL = process.env.SONIC_RPC_URL;
const ENTRY_POINT_ADDRESS = process.env.ENTRY_POINT_ADDRESS;
const PRIVATE_KEY = process.env.BUNDLER_PRIVATE_KEY;
const BENEFICIARY = process.env.BENEFICIARY;
const PORT = parseInt(process.env.PORT || '4337');
const BUNDLE_INTERVAL_MS = parseInt(process.env.BUNDLE_INTERVAL_MS || '15000');
const DATABASE_PATH = process.env.DATABASE_PATH || './bundler.db';
const METRICS_PORT = parseInt(process.env.PROMETHEUS_PORT || '9091');
const CHAIN_ID = parseInt(process.env.SONIC_CHAIN_ID || '14601');

// Validate configuration
if (!PRIVATE_KEY) {
    console.error('❌ ERROR: BUNDLER_PRIVATE_KEY environment variable is required');
    console.error('   The bundler needs a private key to submit transactions');
    console.error('   Generate one with: openssl rand -hex 32');
    process.exit(1);
}

if (!ENTRY_POINT_ADDRESS || !ethers.isAddress(ENTRY_POINT_ADDRESS)) {
    console.error('❌ ERROR: Invalid ENTRY_POINT_ADDRESS');
    console.error(`   Got: ${ENTRY_POINT_ADDRESS}`);
    console.error('   Expected a valid Ethereum address starting with 0x');
    process.exit(1);
}

if (!RPC_URL) {
    console.error('❌ ERROR: SONIC_RPC_URL environment variable is required');
    console.error('   Example: https://rpc.testnet.soniclabs.com');
    process.exit(1);
}

if (!BENEFICIARY || !ethers.isAddress(BENEFICIARY)) {
    console.error('❌ ERROR: Invalid BENEFICIARY address in environment variables');
    console.error(`   Got: ${BENEFICIARY}`);
    console.error('   Expected a valid Ethereum address starting with 0x');
    process.exit(1);
}

async function main() {
    console.log('🚀 Starting Sonic Bundler - EntryPoint v0.8.28');
    console.log('===============================================');
    console.log(`⛓️  Chain ID: ${CHAIN_ID} ${CHAIN_ID === 14601 ? '(Sonic Testnet) ✅' : '(Unknown) ⚠️'}`);
    console.log(`📡 RPC URL: ${RPC_URL}`);
    console.log(`🔗 EntryPoint: ${ENTRY_POINT_ADDRESS}`);
    console.log(`👛 Beneficiary: ${BENEFICIARY}`);
    console.log(`🌐 Port: ${PORT}`);
    console.log(`⏱️  Bundle Interval: ${BUNDLE_INTERVAL_MS}ms`);
    console.log(`💾 Database: ${DATABASE_PATH}`);
    console.log(`📊 Metrics Port: ${METRICS_PORT}`);
    console.log('');

    // Verify EntryPoint is v0.8.28 compatible
    console.log('🔍 Verifying EntryPoint compatibility...');
    if (!ENTRY_POINT_ADDRESS.toLowerCase().startsWith('0x')) {
        console.error('❌ EntryPoint address must start with 0x');
        process.exit(1);
    }
    console.log('✅ EntryPoint address format valid');

    try {
        console.log('\n🔄 Initializing services...');

        // 1. Initialize BlockchainService FIRST
        console.log('🔗 Initializing BlockchainService...');
        const blockchainService = new BlockchainService(
            RPC_URL,
            ENTRY_POINT_ADDRESS,
            PRIVATE_KEY,
            CHAIN_ID
        );

        // 2. Initialize DatabaseManager
        console.log('💾 Initializing DatabaseManager...');
        const databaseManager = new DatabaseManager(DATABASE_PATH);

        // 3. Clear any pending operations from previous run
        console.log('🧹 Clearing stale pending operations...');
        await databaseManager.clearPendingUserOps();

        // 4. Initialize MempoolManager
        console.log('📦 Initializing MempoolManager...');
        const mempoolManager = new MempoolManager(databaseManager);

        // 5. Initialize UserOperationValidator (EntryPoint v0.8.28)
        console.log('✅ Initializing UserOperationValidator (v0.8.28)...');
        const validator = new UserOperationValidator(
            blockchainService,
            ENTRY_POINT_ADDRESS,
            CHAIN_ID
        );

        // 6. Initialize BundleExecutor
        console.log('⚡ Initializing BundleExecutor...');
        const bundleExecutor = new BundleExecutor(
            blockchainService,
            databaseManager,
            mempoolManager,
            BENEFICIARY
        );

        // 7. Initialize MetricsCollector
        console.log('📊 Initializing MetricsCollector...');
        const metricsCollector = new MetricsCollector();

        // 8. Get bundler address
        const bundlerAddress = await blockchainService.getBundlerAddress();
        console.log(`💰 Bundler address: ${bundlerAddress}`);

        // 9. Test Sonic gas price
        console.log('\n🔥 Testing Sonic gas price...');
        try {
            const gasPriceInfo = await blockchainService.getSonicGasPrice();
            console.log(`✅ Sonic Gas Price:`);
            console.log(`   Max Fee Per Gas: ${ethers.formatUnits(gasPriceInfo.maxFeePerGas, 'gwei')} gwei`);
            console.log(`   Max Priority Fee: ${ethers.formatUnits(gasPriceInfo.maxPriorityFeePerGas, 'gwei')} gwei`);
            console.log(`   Base Fee: ${ethers.formatUnits(gasPriceInfo.baseFee, 'gwei')} gwei`);
            console.log(`   Sonic Compliant: ${gasPriceInfo.isSonicCompliant ? '✅ YES' : '❌ NO'}`);

            if (!gasPriceInfo.isSonicCompliant) {
                console.warn('⚠️ WARNING: Gas price does not meet Sonic requirements');
                console.warn('   Minimum required: 55 gwei total (base + priority)');
            }
        } catch (error: any) {
            console.warn('⚠️ Could not fetch gas price:', error.message);
            console.log('🔄 Using fallback Sonic gas price');
            const fallbackGas = sonicGas.getFallbackGasPrice();
            console.log(`   Fallback: ${sonicGas.formatGasForLogging(fallbackGas.maxFeePerGas)}`);
        }

        // 10. ✅ FIXED: Verify EntryPoint compatibility (CORRECT logic)
        console.log('\n🔍 Checking EntryPoint compatibility...');
        try {
            const compatibility = await validator.checkEntryPointCompatibility();
            console.log(`✅ EntryPoint Version: ${compatibility.version}`);
            console.log(`   Address: ${compatibility.address}`);
            console.log(`   Chain ID: ${compatibility.chainId}`);
            console.log(`   Is Sonic: ${compatibility.isSonic ? '✅ YES' : '❌ NO'}`);
            console.log(`   simulateValidation: ${compatibility.supportsSimulateValidation ? '❌ EXISTS (Wrong version!)' : '✅ NOT SUPPORTED (Correct - v0.8.28)'}`);

            // ✅ FIXED: Correct logic - v0.8.28 should NOT have simulateValidation
            if (compatibility.supportsSimulateValidation) {
                console.error('❌ CRITICAL: This is NOT EntryPoint v0.8.28!');
                console.error('   v0.8.28 removed simulateValidation function');
                console.error('   Please use the correct EntryPoint contract');
                process.exit(1);
            } else {
                console.log('✅ Compatible with EntryPoint v0.8.28');
            }
        } catch (error: any) {
            console.error('❌ Failed to check EntryPoint compatibility:', error.message);
            console.log('⚠️ Proceeding anyway, but validation may fail...');
        }

        // 11. Initialize RPCServer with ALL required parameters
        console.log('\n🌐 Initializing RPCServer...');
        const rpcServer = new RPCServer(
            PORT,
            validator,
            mempoolManager,
            databaseManager,
            ENTRY_POINT_ADDRESS,
            CHAIN_ID,                     // Required: chainId
            RPC_URL,                      // Required for RPC forwarding
            bundleExecutor                // Optional: for debug endpoints
        );

        // 12. Start services
        console.log('\n🚀 Starting all services...');

        console.log('🟢 Starting RPC server...');
        rpcServer.start();

        console.log('🟢 Starting auto-bundling...');
        bundleExecutor.startAutoExecution(BUNDLE_INTERVAL_MS);

        console.log('🟢 Starting metrics server...');
        metricsCollector.startMetricsServer(METRICS_PORT);

        // 13. Display startup information
        console.log('\n' + '='.repeat(70));
        console.log('✅ SONIC BUNDLER STARTED SUCCESSFULLY!');
        console.log('='.repeat(70));
        console.log(`📡 RPC Server: http://localhost:${PORT}`);
        console.log(`📊 Metrics: http://localhost:${METRICS_PORT}/metrics`);
        console.log(`🏥 Health: http://localhost:${PORT}/health`);
        console.log(`🔥 Gas Price: http://localhost:${PORT}/gas-price`);
        console.log(`🔗 Chain ID: ${CHAIN_ID}`);
        console.log(`🎯 Entry Point: ${ENTRY_POINT_ADDRESS}`);
        console.log(`💰 Bundler Address: ${bundlerAddress}`);
        console.log(`💰 Beneficiary: ${BENEFICIARY}`);
        console.log(`💾 Database: ${DATABASE_PATH}`);

        console.log('\n🔥 CRITICAL: SONIC GAS REQUIREMENTS');
        console.log('   ' + '═'.repeat(50));
        console.log(`   Minimum gas price: 55 gwei TOTAL (base + priority)`);
        console.log(`   Base fee minimum: 50 Gwei + 10% buffer = 55 Gwei`);
        console.log(`   Priority fee: 0.1-2 Gwei (recommended)`);
        console.log(`   Type: EIP-1559 (Type 2 transactions)`);
        console.log('   ' + '═'.repeat(50));
        console.log('   ⚠️ UserOperations with lower gas prices will be REJECTED');

        console.log('\n📋 Available RPC Methods:');
        console.log('  • eth_sendUserOperation');
        console.log('  • eth_estimateUserOperationGas');
        console.log('  • eth_getUserOperationReceipt');
        console.log('  • eth_getUserOperationByHash');
        console.log('  • eth_supportedEntryPoints');
        console.log('  • eth_chainId');
        console.log('  • eth_gasPrice');
        console.log('  • eth_getTransactionCount');
        console.log('  • eth_getBalance');
        console.log('  • eth_getCode');

        console.log('\n🔧 Debug Endpoints:');
        console.log('  • /mempool - View pending UserOperations');
        console.log('  • /health - System health check');
        console.log('  • /gas-price - Current Sonic gas prices');
        console.log('  • /metrics - Performance metrics');
        console.log('  • debug_bundler_setBundlingMode');
        console.log('  • debug_bundler_getBundlingMode');

        console.log('\n⚠️ IMPORTANT: Fund your bundler with SONIC tokens!');
        console.log('   Address:', bundlerAddress);
        console.log('   Minimum recommended balance: 10 SONIC');
        console.log('   Send SONIC to this address for gas fees');
        console.log('='.repeat(70));

        // 14. Graceful shutdown handlers
        process.on('SIGINT', async () => {
            console.log('\n🛑 Received SIGINT - Shutting down gracefully...');
            bundleExecutor.stopAutoExecution();
            await databaseManager.close();
            console.log('✅ Bundler stopped gracefully');
            process.exit(0);
        });

        process.on('SIGTERM', async () => {
            console.log('\n🛑 Received SIGTERM - Shutting down gracefully...');
            bundleExecutor.stopAutoExecution();
            await databaseManager.close();
            console.log('✅ Bundler stopped gracefully');
            process.exit(0);
        });

        // 15. Uncaught error handling
        process.on('uncaughtException', (error) => {
            console.error('\n🚨 UNCAUGHT EXCEPTION:', error);
            console.error('Stack:', error.stack);
            // Don't exit - let the process continue but log the error
        });

        process.on('unhandledRejection', (reason, promise) => {
            console.error('\n🚨 UNHANDLED REJECTION at:', promise);
            console.error('Reason:', reason);
        });

    } catch (error: any) {
        console.error('\n❌ FAILED TO START BUNDLER:', error.message);
        console.error('Stack trace:', error.stack);
        console.error('\n💡 TROUBLESHOOTING:');
        console.error('1. Check your RPC URL is accessible');
        console.error('2. Verify EntryPoint address is correct');
        console.error('3. Ensure bundler has SONIC tokens for gas');
        console.error('4. Check database permissions');
        process.exit(1);
    }
}

// Run the main function
main().catch((error) => {
    console.error('❌ FATAL ERROR IN MAIN:', error);
    process.exit(1);
});