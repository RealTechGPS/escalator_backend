import { Router } from 'express';
import {
  createAdmin,
  createSuperAdmin,
  deleteAdmin,
  deleteSuperAdmin,
  deleteUser,
  getAdminById,
  getSuperAdminById,
  listAdmins,
  listSuperAdmins,
  replaceAdminOrganizations,
  updateAdmin,
  updateAdminStatus,
  updateSuperAdmin,
  updateSuperAdminStatus,
  createUser,
  getUserAccess,
  getUserById,
  listUsers,
  putUserAccess,
  resetUserPassword,
  updateUser,
  updateUserStatus,
} from '../controllers/user.controller.js';
import { requireAuth, requireRole } from '../middlewares/auth.middleware.js';

export const superAdminRoutes = Router();
superAdminRoutes.use(requireAuth, requireRole('SUPER_ADMIN'));
superAdminRoutes.get('/', listSuperAdmins);
superAdminRoutes.get('/:id', getSuperAdminById);
superAdminRoutes.post('/', createSuperAdmin);
superAdminRoutes.patch('/:id', updateSuperAdmin);
superAdminRoutes.patch('/:id/status', updateSuperAdminStatus);
superAdminRoutes.delete('/:id', deleteSuperAdmin);

export const adminRoutes = Router();
adminRoutes.use(requireAuth, requireRole('SUPER_ADMIN'));
adminRoutes.get('/', listAdmins);
adminRoutes.get('/:id', getAdminById);
adminRoutes.post('/', createAdmin);
adminRoutes.patch('/:id', updateAdmin);
adminRoutes.put('/:id/organizations', replaceAdminOrganizations);
adminRoutes.patch('/:id/status', updateAdminStatus);
adminRoutes.delete('/:id', deleteAdmin);

export const userRoutes = Router();
userRoutes.use(requireAuth, requireRole('SUPER_ADMIN', 'ADMIN'));
userRoutes.get('/', listUsers);
userRoutes.get('/:id/access', getUserAccess);
userRoutes.put('/:id/access', putUserAccess);
userRoutes.get('/:id', getUserById);
userRoutes.post('/', createUser);
userRoutes.patch('/:id', updateUser);
userRoutes.patch('/:id/status', updateUserStatus);
userRoutes.delete('/:id', deleteUser);
userRoutes.patch('/:id/password', resetUserPassword);
