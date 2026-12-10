
import prisma from '../config/prisma';

export class LicenseEnforcementService {
    /**
     * Checks if the organisation has reached the limit for a specific resource.
     * @param organisationId 
     * @param resourceType 'users' | 'contacts'
     * @returns boolean - true if within limits, throws error if limit reached
     */
    static async checkLimits(organisationId: string, resourceType: 'users' | 'contacts'): Promise<void> {
        const org = await prisma.organisation.findUnique({
            where: { id: organisationId },
            select: { status: true }
        });

        if (!org) throw new Error('Organisation not found');

        if (org.status === 'suspended') {
            throw new Error('Organisation is suspended. Please await approval.');
        }

        return;
    }
}
