const express = require('express');
const semantics = require('../ui/semantics');

const router = express.Router();

router.get('/components', (req, res) => {
  const statuses = Object.entries(semantics.STATUS).map(([status, meta]) => ({
    status,
    ...meta,
  }));
  const badges = Object.entries(semantics.BADGE).flatMap(([kind, values]) =>
    Object.entries(values).map(([value, meta]) => ({ kind, value, ...meta }))
  );

  res.render('dev/components', {
    title: 'Components',
    statuses,
    badges,
  });
});

module.exports = router;
