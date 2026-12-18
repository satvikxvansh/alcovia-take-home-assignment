const { PORT } = require('./config');
const { createApp } = require('./app');

const app = createApp();

app.listen(PORT, () => {
  console.log(`Alcovia tool service listening on port ${PORT}`);
});
