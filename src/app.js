const express = require('express');
const { getState, resetStore, initStore } = require('./store');
const { TOOL_DEFINITIONS, executeTool } = require('./services/tools');
const { AppError } = require('./utils/errors');

function createApp() {
  initStore();

  const app = express();
  app.use(express.json());

  // Handle malformed JSON bodies safely
  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({
        ok: false,
        error: { code: 'invalid_request', message: 'Malformed JSON request body' },
      });
    }
    return next(err);
  });

  app.get('/tools', (req, res) => {
    res.json({ ok: true, data: { tools: TOOL_DEFINITIONS } });
  });

  app.post('/tools/:tool_name', (req, res, next) => {
    try {
      const data = executeTool(getState(), req.params.tool_name, req.body);
      res.json({ ok: true, data });
    } catch (err) {
      next(err);
    }
  });

  app.post('/reset', (req, res) => {
    resetStore();
    res.json({ ok: true, data: { reset: true } });
  });

  app.use((req, res) => {
    res.status(404).json({
      ok: false,
      error: { code: 'not_found', message: 'Endpoint not found' },
    });
  });

  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({
        ok: false,
        error: { code: err.code, message: err.message },
      });
    }
    return res.status(500).json({
      ok: false,
      error: { code: 'invalid_request', message: 'An unexpected error occurred' },
    });
  });

  return app;
}

module.exports = { createApp };
