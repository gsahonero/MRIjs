#!/usr/bin/env node
/**
 * Runs the dedicated Node.js test suite with built-in V8 code coverage,
 * printing a human-readable spec + coverage report to stdout while writing
 * standard LCOV output to coverage/lcov.info for Codecov upload.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const coverageDir = path.join(rootDir, 'coverage');
const lcovPath = path.join(coverageDir, 'lcov.info');

fs.mkdirSync(coverageDir, { recursive: true });

const testFiles = fs
    .readdirSync(path.join(rootDir, 'tests'))
    .filter(f => f.endsWith('.test.js'))
    .sort()
    .map(f => path.join('tests', f));

const args = [
    '--test',
    '--experimental-test-coverage',
    '--test-coverage-exclude=tests/**',
    '--test-coverage-exclude=scripts/**',
    '--test-coverage-exclude=vendor/**',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    `--test-reporter-destination=${lcovPath}`,
    ...testFiles
];

const res = spawnSync(process.execPath, args, {
    cwd: rootDir,
    stdio: 'inherit'
});

if (res.status !== 0) {
    process.exit(res.status || 1);
}

if (fs.existsSync(lcovPath)) {
    const sizeKB = (fs.statSync(lcovPath).size / 1024).toFixed(1);
    console.log(`\nLCOV report generated: ${path.relative(rootDir, lcovPath)} (${sizeKB} KB)`);
}
