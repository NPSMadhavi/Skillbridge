import { tenantService } from '../../services/tenantService.js';
import { publicErrorMessage } from '../../utils/publicError.js';

export const checkSlug = async (req, res) => {
  try {
    const result = await tenantService.checkSlugAvailability(req.query.slug || '');
    res.json(result);
  } catch (error) {
    console.error('Check slug error:', error);
    res.status(500).json({ error: publicErrorMessage(error, 'Failed to check slug availability.') });
  }
};

export const listCompanies = async (req, res) => {
  try {
    const companies = await tenantService.listCompanies();
    res.json({ companies });
  } catch (error) {
    console.error('List companies error:', error);
    res.status(500).json({ error: publicErrorMessage(error, 'Failed to retrieve companies.') });
  }
};

export const createCompany = async (req, res) => {
  const {
    fullName,
    nricFin,
    email,
    adminEmail,
    phone,
    companyName,
    name,
    department,
    slug,
    code,
    adminPassword
  } = req.body;

  try {
    const company = await tenantService.createTenant({
      fullName,
      nricFin,
      email,
      adminEmail,
      phone,
      companyName,
      name,
      department,
      slug,
      code,
      adminPassword
    });

    res.status(201).json({
      message: 'Company and dedicated database created successfully.',
      company
    });
  } catch (error) {
    console.error('Create company error:', error);
    res.status(400).json({ error: publicErrorMessage(error, 'Failed to create company.') });
  }
};

export const getCompany = async (req, res) => {
  try {
    const company = await tenantService.getCompanyDetails(req.params.id);
    res.json({ company });
  } catch (error) {
    console.error('Get company error:', error);
    res.status(404).json({ error: publicErrorMessage(error, 'Company not found.') });
  }
};

export const updateStatus = async (req, res) => {
  const { status } = req.body;
  try {
    const company = await tenantService.updateCompanyStatus(req.params.id, status);
    res.json({ message: 'Company status updated successfully.', company });
  } catch (error) {
    console.error('Update company status error:', error);
    res.status(400).json({ error: publicErrorMessage(error, 'Failed to update company status.') });
  }
};

export const updateCompany = async (req, res) => {
  try {
    const company = await tenantService.updateCompany(req.params.id, req.body);
    res.json({ message: 'Company updated successfully.', company });
  } catch (error) {
    console.error('Update company error:', error);
    res.status(400).json({ error: publicErrorMessage(error, 'Failed to update company.') });
  }
};

export const deleteCompany = async (req, res) => {
  // Safe default: Do NOT drop the underlying PostgreSQL database unless explicitly requested with dropDatabase === 'true'
  const dropDatabase = req.query.dropDatabase === 'true' || req.body?.dropDatabase === true;
  try {
    const result = await tenantService.deleteCompany(req.params.id, { dropDatabase });
    res.json(result);
  } catch (error) {
    console.error('Delete company error:', error);
    res.status(400).json({ error: publicErrorMessage(error, 'Failed to delete company.') });
  }
};

export const getCompanyAdmins = async (req, res) => {
  try {
    const data = await tenantService.getCompanyAdmins(req.params.id);
    res.json(data);
  } catch (error) {
    console.error('Get company admins error:', error);
    res.status(400).json({ error: publicErrorMessage(error, 'Failed to retrieve company administrators.') });
  }
};

export const changeCompanyAdminPassword = async (req, res) => {
  const { adminId, adminEmail, password, mustChangePassword, sendEmail } = req.body;
  try {
    const result = await tenantService.changeCompanyAdminPassword(req.params.id, {
      adminId,
      adminEmail,
      password,
      mustChangePassword,
      sendEmail
    });
    res.json(result);
  } catch (error) {
    console.error('Change company admin password error:', error);
    res.status(400).json({ error: publicErrorMessage(error, 'Failed to change company admin password.') });
  }
};
