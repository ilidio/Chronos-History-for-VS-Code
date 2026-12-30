#!/bin/bash
echo "🚀 Starting Chronos Test Suite..."

# 1. Compile TypeScript
echo "📦 Compiling TypeScript..."
npm run compile
if [ $? -ne 0 ]; then
    echo "❌ Compilation failed!"
    exit 1
fi

# 2. Run Feature Tests
echo "🧪 Running Feature Tests..."
node test/run_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Feature tests failed!"
    exit 1
fi

echo "🧪 Running Pro Features Tests..."
node test/pro_features_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Pro Feature tests failed!"
    exit 1
fi

echo "🧪 Running Comprehensive Tests..."
node test/comprehensive_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Comprehensive tests failed!"
    exit 1
fi

echo "🧪 Running Comparison Tests (real git)..."
node test/comparison_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Comparison tests failed!"
    exit 1
fi

echo "🧪 Running Git Parser Tests..."
node test/git_parser_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Git Parser tests failed!"
    exit 1
fi

echo "🧪 Running Path Matching Tests..."
node test/path_matching_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Path Matching tests failed!"
    exit 1
fi

# 3. Run Menu Tests
echo "🧪 Running Menu Tests..."
node test/menu_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Menu tests failed!"
    exit 1
fi

echo "🧪 Running Interop Hash Conformance Tests..."
node test/interop_hash_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Interop hash conformance tests failed!"
    exit 1
fi

echo "🧪 Running Selection History Tests..."
node test/selection_history_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Selection History tests failed!"
    exit 1
fi

echo "🧪 Running Context Resolver Tests..."
node test/context_resolver_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Context Resolver tests failed!"
    exit 1
fi

echo "🧪 Running Content Anchor Tests..."
node test/content_anchor_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Content Anchor tests failed!"
    exit 1
fi

echo "🧪 Running Git Range Failure Tests..."
node test/git_range_failure_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Git Range Failure tests failed!"
    exit 1
fi

echo "🧪 Running Git Integration Tests (real git)..."
node test/git_integration_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Git Integration tests failed!"
    exit 1
fi

echo "🧪 Running Hard Git History Tests (real git, awkward history)..."
node test/git_hard_history_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Hard git history tests failed!"
    exit 1
fi

echo "🧪 Running History-Loss Regression Tests..."
node test/data_loss_tests.js
if [ $? -ne 0 ]; then
    echo "❌ History-loss regression tests failed!"
    exit 1
fi

echo "🧪 Running Restore/Import Regression Tests..."
node test/restore_import_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Restore/import regression tests failed!"
    exit 1
fi

echo "🧪 Running Capture/Storage Regression Tests..."
node test/storage_capture_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Capture/storage regression tests failed!"
    exit 1
fi

echo "🧪 Running Git Repository Layout Tests (real git)..."
node test/git_repository_layout_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Git repository layout tests failed!"
    exit 1
fi

echo "🧪 Running AI Safety Tests..."
node test/ai_safety_tests.js
if [ $? -ne 0 ]; then
    echo "❌ AI safety tests failed!"
    exit 1
fi

echo "🧪 Running Webview Tests..."
node test/webview_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Webview tests failed!"
    exit 1
fi

echo "🧪 Running Selection Restore Tests (real git)..."
node test/selection_restore_tests.js
if [ $? -ne 0 ]; then
    echo "❌ Selection restore tests failed!"
    exit 1
fi

echo "🧪 Running New Features Tests..."
node test/new_features_tests.js
if [ $? -ne 0 ]; then
    echo "❌ New Features tests failed!"
    exit 1
fi

echo "🧪 Running Storage Path Tests..."
node test/test_storage_paths.js
if [ $? -ne 0 ]; then
    echo "❌ Storage Path tests failed!"
    exit 1
fi

echo "✅ All tests passed successfully!"
