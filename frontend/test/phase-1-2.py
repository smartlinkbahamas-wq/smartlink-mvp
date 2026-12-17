"""Run against the production-mode Next server at 127.0.0.1:3629. All APIs are mocked."""
from os import getenv
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright, expect
import re

INVOICE = dict(id='draft', reference='INV-1', status='draft', job_name='Flowers', customer_name='Jules',
               currency='USD', total=100, subtotal=100, balance=100, discount_percent=0, discount_amount=0,
               additional_costs=0, tax_rate_percent=0, deposit_amount=0, payments=[],
               line_items=[dict(label='Flowers', lineTotal=100), dict(label='Colour', informational=True, value='Pink')])
PENDING = dict(id='appointment', source='smartlink', customer_name='Alex', service_name='Haircut',
               scheduled_on='2099-01-05', starts_at='12:00:00', ends_at='12:45', status='pending', duration_minutes=45)
JOB = {'job': {'reference': 'JOB-0001', 'jobName': 'Haircut', 'providerName': 'Provider'}, 'alreadyConfirmed': False}
FIXTURES = {
    'experts/applications/me': {'expert': {'id': 'demo'}},
    'auth/session/me': {'role': 'expert', 'email': 'demo@example.test', 'roles': ['expert']},
    'confirm-completion': JOB,
    'hub/library': {'items': [], 'templates': [], 'categories': ['Florist'], 'vatEligible': False,
                    'suggestions': [{'category': 'Florist', 'label': 'Vase', 'charge_type': 'chargeable'}]},
    'service-menu/mine': {'items': [dict(id='svc', name='Haircut', duration_minutes=45, is_active=True,
                                         additional_charges=[], pricing_mode='fixed', price=20)]},
    'hub/jobs': {'jobs': []}, 'hub/quotations': {'quotations': []}, 'hub/invoices': {'invoices': [INVOICE]},
    'calendar/blocks': {'blocks': []}, 'calendar/working-hours': {'workingHours': []},
}
patches = []


def respond(route):
    url = urlparse(route.request.url)
    if url.hostname == '127.0.0.1' and url.port == 3629 and not url.path.startswith('/api/'):
        return route.continue_()
    if '/api/' not in url.path:
        return route.abort()
    path = url.path.split('/api/')[-1].rstrip('/')
    query = parse_qs(url.query)
    body = {'success': True, 'data': FIXTURES.get(path, {})}
    if path.endswith(('/submit', '/survey')):
        body['message'] = 'Response received'
    if path == 'calendar/bookings':
        show = 'status' in query or query.get('from') == ['2099-01-05']
        body['data'] = {'bookings': [PENDING] if show else []}
    if path == 'calendar/availability':
        body['data'] = {'date': query['date'][0], 'slots': [dict(startsAt='10:30', endsAt='11:30', available=True)]}
    if path == 'hub/invoices/draft' and route.request.method == 'PATCH':
        patches.append(route.request.post_data_json)
        body['data'] = dict(INVOICE, discount_percent=10, total=90, balance=90)
    route.fulfill(json=body, headers={'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*',
                                     'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS'})


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=getenv('CHROMIUM_PATH'), headless=True)
    page = browser.new_page(viewport={'width': 1280, 'height': 860}, service_workers='block')
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script("localStorage.setItem('smartlink_access_token','test-session');localStorage.setItem('smartlink_role','expert');")
    page.route('**/*', respond)

    def visit(path):
        page.goto('http://127.0.0.1:3629' + path, wait_until='networkidle')

    try:
        visit('/confirm-completion#t=demo')
        page.locator('input[type=radio]').first.check(force=True)
        send = page.get_by_text('Send my answer', exact=True)
        expect(send).to_be_disabled()
        page.locator('input[autocomplete=one-time-code]').fill('123456')
        send.click()
        expect(page.get_by_text('Response received')).to_be_visible()
        visit('/confirm-completion?survey=1#t=demo')
        expect(page.locator('input[type=radio],input[autocomplete=one-time-code]')).to_have_count(0)
        page.locator('[aria-label="Overall rating"] button').last.click()
        send.click()
        expect(page.get_by_text('Response received')).to_be_visible()
        visit('/expert-dashboard/quotations')
        page.get_by_role('button', name=re.compile('new quotation|create quotation', re.I)).first.click()
        page.locator('summary').filter(has_text='suggested charges').click()
        page.get_by_text('+ Vase', exact=True).click()
        expect(page.locator('#q-tax-rate')).to_be_disabled()
        page.locator('#q-validity').fill('0.5')
        visit('/expert-dashboard/calendar')
        page.get_by_role('button', name=re.compile('Alex.*Review')).click()
        expect(page.get_by_role('button', name='Confirm', exact=True)).to_be_visible()
        page.get_by_text('10:30–11:30', exact=True).click()
        expect(page.locator('#bk-date')).to_have_value('2099-01-05')
        expect(page.locator('#bk-time')).to_have_value('10:30')
        page.get_by_label('Choose a saved service').select_option('svc')
        expect(page.locator('#bk-duration')).to_have_value('45')
        visit('/expert-dashboard/invoices')
        page.get_by_text('Edit draft', exact=True).click()
        expect(page.get_by_text('Pink', exact=True)).to_be_visible()
        expect(page.locator('[name=taxRatePercent]')).to_be_disabled()
        page.locator('[name=discountPercent]').fill('10')
        page.get_by_text('Save draft', exact=True).click()
        expect(page.get_by_text(re.compile('INV-1 saved'))).to_be_visible()
        assert patches[0]['discountPercent'] == 10 and patches[0]['taxRatePercent'] == 0
        assert not errors, errors
        print('All browser checks passed')
    finally:
        if errors:
            print(errors)
        browser.close()
