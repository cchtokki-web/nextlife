import { describe, test, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tooltip } from '@/web/components/ui/Tooltip';
import { HelpTip } from '@/web/components/form/HelpTip';
import userEvent from '@testing-library/user-event';

describe('Tooltip', () => {
  test('포인터로 연 도움말은 포커스가 바뀌지 않는 바깥 터치에도 닫힌다', () => {
    render(<Tooltip label="설명입니다">용어</Tooltip>);
    const trigger = screen.getByRole('button', { name: '용어' });
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.pointerDown(document.body, { pointerType: 'touch' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('오른쪽 화면 가장자리에서 설명 상자를 화면 안으로 옮긴다', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return (this.getAttribute('role') === 'tooltip'
        ? { left: 950, right: 1250, width: 300 }
        : { left: 950, right: 964, width: 14 }) as DOMRect;
    });
    try {
      render(<Tooltip label="설명입니다">용어</Tooltip>);
      fireEvent.focus(screen.getByRole('button', { name: '용어' }));
      expect(screen.getByRole('tooltip')).toHaveStyle({ left: '-234px' });
    } finally {
      rect.mockRestore();
    }
  });
  test.each(['{Enter}', ' '])('포커스로 열린 도움말을 첫 키 활성화 %s로 닫고 다시 연다', async (key) => {
    const user = userEvent.setup();
    render(<HelpTip text="도움말 내용" />);
    await user.tab();
    const trigger = screen.getByRole('button', { name: '도움말' });
    expect(trigger).toHaveAccessibleDescription('도움말 내용');
    await user.keyboard(key);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.keyboard(key);
    expect(trigger).toHaveAccessibleDescription('도움말 내용');
  });
  test('도움말은 키보드로 열고 Escape와 Space로 조작된다', async () => {
    const user = userEvent.setup();
    render(<HelpTip text="도움말 내용" />);
    await user.tab();
    const trigger = screen.getByRole('button', { name: '도움말' });
    expect(trigger).toHaveAccessibleDescription('도움말 내용');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    await user.keyboard(' ');
    expect(trigger).toHaveAccessibleDescription('도움말 내용');
    await user.keyboard(' ');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('포커스 중 마우스가 떠나도 설명은 유지된다', async () => {
    const user = userEvent.setup();
    render(<HelpTip text="도움말 내용" />);
    await user.tab();
    const trigger = screen.getByRole('button', { name: '도움말' });
    expect(trigger).toHaveFocus();
    fireEvent.mouseEnter(trigger);
    fireEvent.mouseLeave(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent('도움말 내용');
  });
  test('Escape는 다른 곳에 포커스가 있어도 열린 설명을 닫는다', () => {
    render(<><input aria-label="입력" /><Tooltip label="설명입니다"><span>용어</span></Tooltip></>);
    screen.getByRole('textbox').focus();
    fireEvent.mouseEnter(screen.getByRole('button', { name: '용어' }));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('클릭으로 설명을 열고 다시 닫는다', () => {
    render(<Tooltip label="설명입니다"><span>용어</span></Tooltip>);
    const trigger = screen.getByRole('button', { name: '용어' });
    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip')).toHaveTextContent('설명입니다');
    expect(trigger).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id);
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
  test('기본 상태에서는 role=tooltip 요소가 렌더링되지 않는다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  test('포커스를 받으면 role=tooltip 요소가 나타나고 트리거가 aria-describedby로 연결된다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    const trigger = screen.getByText('용어').parentElement!; // tabIndex를 가진 포커스 가능 래퍼
    fireEvent.focus(trigger);

    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('설명입니다');
    expect(trigger).toHaveAttribute('aria-describedby', tooltip.id);
  });

  test('포커스가 벗어나면(blur) 툴팁이 사라진다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    const trigger = screen.getByText('용어').parentElement!;
    fireEvent.focus(trigger);
    fireEvent.blur(trigger);

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  test('마우스 hover로도 나타나고 mouseLeave로 사라진다', () => {
    render(
      <Tooltip label="설명입니다">
        <span>용어</span>
      </Tooltip>
    );
    const trigger = screen.getByText('용어');
    fireEvent.mouseEnter(trigger.parentElement!);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.mouseLeave(trigger.parentElement!);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});
