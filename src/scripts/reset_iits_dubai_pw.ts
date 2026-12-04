import prisma from '../config/prisma';
import bcrypt from 'bcryptjs';
async function main() {
  const u = await prisma.user.findFirst({ where: { email: 'iits@dubai.org' }, select: { id: true, organisationId: true } });
  if (!u) throw new Error('not found');
  const hash = await bcrypt.hash('123456', 10);
  await prisma.user.update({ where: { id: u.id }, data: { password: hash, plainPassword: '123456', resetPasswordToken: null, resetPasswordExpire: null } });
  const chk = await prisma.user.findUnique({ where: { id: u.id }, select: { password: true } });
  console.log('verify', await bcrypt.compare('123456', chk!.password));
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => process.exit());
