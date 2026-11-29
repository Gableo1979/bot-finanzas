const main = require('./index');

// Ruta dedicada para cron jobs: fuerza action=ejecutar
module.exports = (req, res) => {
  req.query = Object.assign({}, req.query, { action: 'ejecutar' });
  return main(req, res);
};
