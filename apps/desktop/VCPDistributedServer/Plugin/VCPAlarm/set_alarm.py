# -*- coding: utf-8 -*-
import sys
import json
import os
import subprocess
import time

def print_json_output(status, result=None, error=None, extra=None):
    """Helper function to format and print JSON output."""
    output = {"status": status}
    if result is not None:
        output["result"] = result
    if error is not None:
        output["error"] = error
    if extra:
        output.update(extra)
    print(json.dumps(output, ensure_ascii=False))

def reject_alarm(message):
    # Successful RPC, declined operation. No child has been launched.
    print_json_output("success", result={"success": False, "stateChanged": False, "error": message})

def alarm_due_info(time_description, reminder_text):
    try:
        import dateparser
        target = dateparser.parse(time_description, settings={'PREFER_DATES_FROM': 'future'})
    except Exception:
        return None
    if not target:
        return None
    return {"due_at": int(target.timestamp() * 1000), "reminder_text": reminder_text}

def main():
    try:
        # 1. Read input from stdin
        input_line = sys.stdin.readline()
        if not input_line:
            raise ValueError("No input received from stdin.")
            
        input_data = json.loads(input_line)
        time_description = input_data.get("time_description")
        reminder_text = input_data.get("reminder_text", "")

        if not time_description:
            return reject_alarm("缺少 time_description，请指定未来的时间。")

        if reminder_text is None:
            reminder_text = ""
        else:
            reminder_text = str(reminder_text).strip()

        due = alarm_due_info(time_description, reminder_text)
        if not due or due["due_at"] <= time.time() * 1000:
            return reject_alarm("无法确定未来的提醒时间，请检查 time_description。")

        # 2. Prepare paths for the background script and its assets
        current_dir = os.path.dirname(os.path.abspath(__file__))
        run_alarm_script_path = os.path.join(current_dir, "run_alarm.py")
        audio_path = os.path.join(current_dir, "AlarmRing.mp3")
        image_path = os.path.join(current_dir, "VCPAgent.png")
        
        # Ensure the background script exists
        if not os.path.exists(run_alarm_script_path):
            return reject_alarm("缺少闹钟程序，未安排提醒。")

        # 3. Launch the background process
        # We use sys.executable to ensure we're using the same Python interpreter
        # that's running this script.
        command = [
            sys.executable,
            run_alarm_script_path,
            f"due-ms={due['due_at']}",
            audio_path,
            image_path,
            reminder_text
        ]

        # Use DETACHED_PROCESS creation flag on Windows to ensure the new process
        # runs independently and isn't terminated when this parent script exits.
        # For Linux/macOS, the default behavior of Popen is usually sufficient.
        creation_flags = 0
        if sys.platform == "win32":
            creation_flags = subprocess.DETACHED_PROCESS

        subprocess.Popen(command, creationflags=creation_flags, close_fds=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        # 4. Immediately respond with success
        success_message = f"已启动定时进程，到点弹窗和响铃尚未确认。时间：{time_description}"
        if reminder_text:
            success_message += f"，提醒事项：{reminder_text}"
        # 到点时间（毫秒时间戳），给客户端做到点提醒用；解析方式与 run_alarm.py 相同，算不出就不带
        print_json_output(status="success", result=success_message, extra=due)
        sys.stdout.flush()

    except Exception as e:
        print_json_output(status="error", error=f"An error occurred: {str(e)}")
        sys.stdout.flush()

if __name__ == "__main__":
    main()