
require('dotenv').config();
const express = require('express');
const path = require('path');
const analyzeHandler = require('./api/analyze');

const app = express();

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.all('/api/analyze', (req, res) => analyzeHandler(req, res));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`PDF Analyzer running at http://localhost:${PORT}`);
  if (!process.env.GEMINI_API_KEY) {
    console.log(process.env.GEMINI_API_KEY)
    console.warn('WARNING: GEMINI_API_KEY is not set. Requests will fail until you set it (see .env.example).');
  }
});
