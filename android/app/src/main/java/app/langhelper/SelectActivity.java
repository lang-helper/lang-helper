package app.langhelper;

/**
 * 选中文字 → 菜单里的「lang-helper」（PROCESS_TEXT）进这里：透明窗口，网页只在下半屏画一张卡片（从下往上滑出来），
 * 上面露出原来的 App，点露出来的地方就关闭。和 SheetActivity 一样的 WebView 和 AndroidBridge，
 * 只是窗口透明（主题 Theme.Sheet.Popup），并告诉网页 getInitial() 里 "window": "half"。
 * 从桌面图标打开的还是 SheetActivity（全屏）。
 */
public class SelectActivity extends SheetActivity {

    @Override
    protected boolean halfWindow() {
        return true;
    }
}
