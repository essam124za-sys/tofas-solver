const express = require('express');
const cors = require('cors');
const path = require('path');
const puppeteer = require('puppeteer');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const PORTAL_URL = 'https://sprix-portal.com/';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

async function askGeminiWithImage(pageText, optionsList, screenshotBase64) {
  if (!GEMINI_API_KEY) {
    throw new Error('مفتاح GEMINI_API_KEY غير مضاف في إعدادات السيرفر (Environment Variables).');
  }

  const prompt = `أنت خبير في حل اختبارات توفاس (TOFAS) في البرمجة والرياضيات.
انظر إلى صورة السؤال والنص المستخرج من الصفحة، ثم اختر الإجابة الصحيحة بدقة 100%.

نص الصفحة:
${pageText.slice(0, 1500)}

الاختيارات المتاحة (مرتبة بالأرقام):
${optionsList.map((opt, idx) => `${idx}: ${opt}`).join('\n')}

مهم جداً: أجب برقم الاختيار الصحيح فقط (مثل: 0 أو 1 أو 2 أو 3) بدون أي كلمات أو شرح.`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: 'image/jpeg',
                  data: screenshotBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          temperature: 0.1
        }
      })
    }
  );

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error?.message || 'فشل الاتصال بـ Gemini API');
  }

  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '0';
  const match = rawText.match(/\d+/);
  const index = match ? parseInt(match[0], 10) : 0;
  return index >= 0 && index < optionsList.length ? index : 0;
}

app.post('/solve', async (req, res) => {
  const { username, password } = req.body;
  let browser;

  try {
    browser = await puppeteer.launch({
      headless: 'new',
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu'
      ]
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });

    // 1. فتح بوابة سبركس / توفاس
    await page.goto(PORTAL_URL, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(1500);

    // 2. الضغط على أول زر "تسجيل الدخول" (الخاص بالاختبار التجريبي)
    const clickedTrial = await page.evaluate(() => {
      const elements = Array.from(document.querySelectorAll('a, button'));
      const loginBtn = elements.find((el) =>
        el.innerText && el.innerText.trim().includes('تسجيل الدخول')
      );
      if (loginBtn) {
        loginBtn.click();
        return true;
      }
      return false;
    });

    if (clickedTrial) {
      await sleep(2500);
    }

    // 3. البحث عن خانة اسم المستخدم وكلمة السر وإدخال البيانات
    const userInput = await page.$(
      'input[type="text"], input[type="email"], input[type="number"], input[type="tel"], input:not([type])'
    );
    const passInput = await page.$('input[type="password"]');

    if (!userInput || !passInput) {
      const shot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 65 });
      await browser.close();
      return res.json({
        message: 'لم أجد خانات تسجيل الدخول في الصفحة المفتوحة. راجع الصورة بالأسفل.',
        screenshot: shot
      });
    }

    await userInput.click({ clickCount: 3 });
    await userInput.type(username, { delay: 40 });
    await passInput.click({ clickCount: 3 });
    await passInput.type(password, { delay: 40 });

    // الضغط على زر الدخول
    await page.evaluate(() => {
      const submit =
        document.querySelector('button[type="submit"], input[type="submit"]') ||
        Array.from(document.querySelectorAll('button')).find((b) =>
          /دخول|Login|Sign in/i.test(b.innerText)
        );
      if (submit) submit.click();
    });

    await sleep(3500);

    // التحقق هل ما زال في صفحة تسجيل الدخول
    const stillOnLogin = await page.$('input[type="password"]');
    if (stillOnLogin) {
      const shot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 65 });
      await browser.close();
      return res.json({
        message: 'لم يتم الدخول للحساب (تأكد من الرقم وكلمة السر، أو راجع الصورة بالأسفل).',
        screenshot: shot
      });
    }

    // 4. حلقة حل الأسئلة تلقائياً
    let solvedCount = 0;

    for (let step = 0; step < 60; step++) {
      await sleep(1500);

      const optionsData = await page.evaluate(() => {
        const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
        if (radios.length > 0) {
          return radios.map((r, i) => {
            const label =
              (r.id && document.querySelector(`label[for="${r.id}"]`)?.innerText) ||
              r.closest('label')?.innerText ||
              r.parentElement?.innerText ||
              `اختيار ${i + 1}`;
            return label.trim();
          });
        }
        return [];
      });

      // إذا كانت هناك شاشة تعليمات قبل السؤال الأول وبها زر بدء
      if (optionsData.length === 0) {
        const started = await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('button, a'));
          const startBtn = btns.find((b) =>
            /بدء|ابدأ|Start|Begin/i.test(b.innerText || '')
          );
          if (startBtn) {
            startBtn.click();
            return true;
          }
          return false;
        });

        if (started) {
          await sleep(2000);
          continue;
        } else {
          break;
        }
      }

      const pageText = await page.evaluate(() => document.body.innerText || '');
      const screenshotBase64 = await page.screenshot({
        encoding: 'base64',
        type: 'jpeg',
        quality: 70
      });

      const chosenIndex = await askGeminiWithImage(pageText, optionsData, screenshotBase64);

      await page.evaluate((idx) => {
        const radios = Array.from(document.querySelectorAll('input[type="radio"]'));
        if (radios[idx]) {
          radios[idx].click();
          const label =
            (radios[idx].id && document.querySelector(`label[for="${radios[idx].id}"]`)) ||
            radios[idx].closest('label');
          if (label) label.click();
        }
      }, chosenIndex);

      solvedCount++;
      await sleep(600);

      const navResult = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, input[type="button"], input[type="submit"]'));
        const nextBtn = btns.find((b) =>
          /التالي|Next/i.test(b.innerText || b.value || '')
        );
        if (nextBtn && !nextBtn.disabled) {
          nextBtn.click();
          return 'next';
        }
        const finishBtn = btns.find((b) =>
          /تسليم|إنهاء|ارسال|إرسال|Finish|Submit/i.test(b.innerText || b.value || '')
        );
        if (finishBtn && !finishBtn.disabled) {
          finishBtn.click();
          return 'finish';
        }
        return 'none';
      });

      if (navResult === 'finish') {
        await sleep(1500);
        await page.evaluate(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const confirmBtn = btns.find((b) =>
            /تأكيد|نعم|موافق|Yes|OK|Confirm/i.test(b.innerText || '')
          );
          if (confirmBtn) confirmBtn.click();
        });
        await sleep(2000);
        break;
      }

      if (navResult === 'none') {
        break;
      }
    }

    const finalShot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 70 });
    await browser.close();

    res.json({
      message:
        solvedCount > 0
          ? `تم حل ${solvedCount} سؤال بنجاح! راجع النتيجة في الصورة بالأسفل.`
          : 'تم تسجيل الدخول، لكن لم يتم العثور على أسئلة مفتوحة حالياً. راجع الصورة بالأسفل.',
      screenshot: finalShot
    });
  } catch (err) {
    if (browser) await browser.close();
    res.status(500).json({ message: 'حدث خطأ أثناء التنفيذ: ' + err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
        
