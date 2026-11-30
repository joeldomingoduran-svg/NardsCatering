const express = require('express');
const router = express.Router();
const menuController = require('../Controller/menuController');
const { requireInternalUser } = require('../Middleware/authMiddleware');
const { requirePermission } = require('../Model/permissions');
const canManage = [requireInternalUser, requirePermission('packages.manage')];

router.get('/', menuController.getAllMenu);
router.post('/', ...canManage, menuController.createMenu);
router.get('/:id', menuController.getMenuById);
router.put('/:id', ...canManage, menuController.updateMenu);
router.delete('/:id', ...canManage, menuController.deleteMenu);

module.exports = router;
