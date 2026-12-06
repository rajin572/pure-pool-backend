export const roles = {
  admin: ['ADMIN'],
  office: ['ADMIN', 'MANAGER', 'BACK_OFFICE'],
  field: ['ADMIN', 'MANAGER', 'BACK_OFFICE', 'TECHNICIAN'],
};
export const isOffice = (u) => roles.office.includes(u.role);
export const ownCustomer = (user, id) => isOffice(user) || String(user._id) === String(id);
