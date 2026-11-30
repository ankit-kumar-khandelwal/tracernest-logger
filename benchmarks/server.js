#!/usr/bin/env node

/**
 * TracerNest Benchmark Dashboard Server
 *
 * Lightweight, zero-dependency local web server to view interactive benchmark
 * reports, download datasets, and trigger live benchmark runs.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { exec } = require('node:child_process');

const PORT = parseInt(process.env.BENCHMARK_PORT || '3030', 10);
const HOST = process.env.BENCHMARK_HOST || '127.0.0.1';

const htmlPath = path.join(__dirname, 'dashboard.html');
const dataPath = path.join(__dirname, 'data', 'benchmark-suite-results.json');
const resultsPath = path.join(__dirname, 'data', 'benchmark-results.json');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // CORS headers for local tools
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // 1. Dashboard UI
  if (pathname === '/' || pathname === '/dashboard' || pathname === '/index.html') {
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(htmlPath).pipe(res);
      return;
    }
  }

  // 2. Benchmark Suite Results JSON
  if (pathname === '/data/benchmark-suite-results.json' || pathname === '/api/results') {
    const targetFile = fs.existsSync(resultsPath) ? resultsPath : dataPath;
    if (fs.existsSync(targetFile)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      fs.createReadStream(targetFile).pipe(res);
      return;
    }
  }

  // 3. Trigger Live Benchmark Run
  if (pathname === '/api/run' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const runnerScript = path.join(__dirname, 'runner.js');
    exec(`node "${runnerScript}" --iterations=10000 --output=json`, (err, stdout, stderr) => {
      if (err) {
        res.end(JSON.stringify({ success: false, error: err.message, stderr }));
      } else {
        const latest = fs.existsSync(resultsPath) ? JSON.parse(fs.readFileSync(resultsPath, 'utf8')) : null;
        res.end(JSON.stringify({ success: true, message: 'Benchmark completed successfully', data: latest }));
      }
    });
    return;
  }

  // 404 Fallback
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

server.listen(PORT, HOST, () => {
  console.log(`\n================================================================`);
  console.log(`  TRACERNEST BENCHMARK DASHBOARD ACTIVE`);
  console.log(`================================================================`);
  console.log(`  Local URL:   http://${HOST}:${PORT}/`);
  console.log(`  JSON Data:   http://${HOST}:${PORT}/api/results`);
  console.log(`  API Trigger: POST http://${HOST}:${PORT}/api/run`);
  console.log(`================================================================\n`);
});
