# Gradebook+ – Course Dashboard for Brightspace

A Chrome extension that shows all your Brightspace grades and upcoming assignments on one page.

## Install

1. Unzip this folder.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `brightspace-grades` folder.
4. Pin the extension so its icon stays in the toolbar.

## Use

- Log in to Brightspace. You'll see a **Gradebook+** button in the bottom-right corner. You can also click the extension's toolbar icon.
- Click a course to see each grade item. Click the course name to open its Grades page.
- **Hide** removes junk courses like orientation or training shells. **Show past courses** brings back old semesters.
- Switch to the **Assignments** tab to see every assignment and quiz from your current courses, sorted by due date. Items due in the next two days are highlighted, graded ones show their grade, and **Show past due** brings back work whose due date has passed. Click an item to open it.

## How it works

- It only runs on `*.brightspace.com` / `*.desire2learn.com`.
- It makes read-only GET requests to Brightspace's API using the session you're already logged in with. No passwords, no API keys, nothing sent anywhere else.
- Endpoints:
  - `/d2l/api/versions/` to pick API versions
  - `/d2l/api/lp/{v}/enrollments/myenrollments/?orgUnitTypeId=3` for courses
  - `/d2l/api/le/{v}/{ou}/grades/final/values/myGradeValue` for the released final grade
  - `/d2l/api/le/{v}/{ou}/grades/values/myGradeValues/` for grade items
  - `/d2l/api/le/{v}/{ou}/dropbox/folders/` for assignments
  - `/d2l/api/le/{v}/{ou}/quizzes/` for quizzes
- If the instructor hasn't released the final grade, it estimates one from graded items using each item's weighted value. Ungraded work isn't counted. Dropped grades and category drop rules aren't applied, so the estimate can be off for some courses.

Clicking the toolbar icon while you're not on Brightspace opens `purdue.brightspace.com`. Change `DEFAULT_HOST` in `background.js` for another school.
